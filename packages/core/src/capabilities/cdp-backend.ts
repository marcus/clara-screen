/**
 * Chrome DevTools Protocol for Chromium and Electron targets, live or headless, over Node's built-in WebSocket.
 * Everything here is in the background, including drags and wheel scrolling, so it is the preferred route for web
 * content. One CdpBackend is one page target; attach as many as there are pages to drive in parallel.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { ScreenRefusal } from '../types.ts'
import type { Frame, PageDialog, Point } from '../types.ts'
import type { AxSurface } from './ax-backend.ts'
import { identifyBrowser, localProbe, machineProbe } from './cdp-browser.ts'
import { keyEvents, parseKeys, typedTextLimit, typingSteps } from './cdp-keys.ts'
import type { BrowserIdentity } from './cdp-browser.ts'
import { countingApart, noteSent } from './sent.ts'
import { blockerFromPageText, clamp } from './types.ts'
import type { BackendHealth, BlockerInfo, CapabilityBackend, CaptureRect, MouseButton, MouseState, SurfaceTarget, VlaSurface } from './types.ts'

/** The slice of WebSocket this file uses, so a test can hand in its own. */
export interface WebSocketLike {
  send(data: string): void
  close(): void
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: any) => void): void
}
export type WebSocketFactory = (url: string) => WebSocketLike

export interface CdpTarget { id: string; type: string; title: string; url: string; webSocketDebuggerUrl?: string }
export interface CdpOptions {
  /** The page's own WebSocket URL (`ws://host:port/devtools/page/<id>`). */
  wsUrl: string
  surface?: SurfaceTarget
  /** The bundle id policy sees for this target. Leave it out and the browser that serves the endpoint is identified instead. */
  bundle?: string
  /**
   * For tests: how the browser is identified, instead of asking this machine (see identifyBrowser). `stop` fires
   * when the backend is closed while the lookup is still running.
   */
  identify?: (wsUrl: string, browserPid: () => Promise<number | undefined>, stop?: AbortSignal) => Promise<BrowserIdentity>
  title?: string
  webSocket?: WebSocketFactory
  timeoutMs?: number
  connectTimeoutMs?: number
  /** How long the page may leave its first call unanswered before it is taken to be held, by a dialog from before this connection or a script that never yields. */
  stallMs?: number
}
export interface CdpQuery { selector?: string; text?: string; name?: string; role?: string; point?: Point }
export interface PageOutlineOptions { query?: string; role?: string; exactName?: string; maxBytes?: number }
/**
 * `shown` of `total` matching elements are in `text`. When some are not, `truncated` is true and the last line of
 * `text` says how many. `clipped` of the names shown are cut at 80 characters, and a line of `text` says that too.
 */
export interface PageOutline { clipped?: number; text: string; shown: number; total: number; truncated: boolean }
export interface CdpLocated {
  x: number; y: number; frame: Frame; tag?: string; text?: string
  /**
   * The element is a credential field (see SECRET_FIELD): `text` never holds its value. Text that the element shows
   * as its own, as a control the page builds can, is text on the page and is returned.
   */
  secure?: true
  /** Asked for with `look`: what the page has at the point, as a click there would find it. */
  under?: PageUnder
  /**
   * The element's middle was outside the part of the page that shows, so the page was asked to scroll it into view
   * (LOCATE). What the page shows has moved: a picture of it from before is a picture of the page as it was.
   */
  scrolled?: true
  /**
   * Asked for with `field`: the element is not one for text (PAGE_FIELD), so nothing is to be pressed for it. The
   * page was not scrolled for it, and the answer says nothing of what is at the point (`under`).
   */
  notField?: PageNotField
}
/**
 * An element that a search for a field found and that is not one for text. `kind` is there where the element is
 * known to take no text, because it is a control of another kind: a word such as `button`, `link`, `checkbox` or
 * `select`. With `label` the element is the label of such a control, or inside one, and the kind is the control's.
 * `secure`: the element is a credential field (SECRET_FIELD).
 *
 * Nothing the page wrote is in it: no label, and no role or tag in the page's own words. Nothing was sent for
 * this answer, and a caller that may act on a page need not be one that may read it, so an answer that quoted the
 * element would read a page out to such a caller, one search at a time.
 */
export interface PageNotField { kind?: string; label?: true; secure?: true }
/**
 * What a page has at a point, looked at before a click is pressed there (LOOK). `covered`: what is on top there is
 * neither the element the click is meant for nor inside it, and `cover` names it by its role and its label. A
 * credential field is never named: `secure` says that one is at the point, as the cover or inside the element.
 * `unread`: the point lies in a frame of another origin, which a page cannot look into, so what a click lands on
 * in there is not known. `away`: the point is outside the part of the page that shows, where the page has nothing
 * and a press does not reach the element it is meant for: a real page gives it to its root. `name` is the element
 * the click is meant for, in the words of a refusal.
 */
export interface PageUnder { covered?: true; cover?: { role: string; label: string }; secure?: true; unread?: 'frame'; away?: true; name?: string }
/** What a page says of its own viewport: its size in CSS pixels, scroll bars included, and how it is shown. */
export interface PageLayout {
  width: number; height: number
  /** Window points per CSS pixel: 1.25 at a page zoom of 125 %. */
  zoom: number
  /** The pinch zoom on top of that; 1 when there is none. */
  scale: number
  /** Whether the page is the one showing in its window: false for a background tab and for a minimized window. */
  visible: boolean
  title: string
}
/** Something of the window that is open over its page: a menu, a popover, a sheet or a dialog, with its place in window points when it has one. */
export interface PageCover { surface: AxSurface; label: string; frame?: Frame }
/** Where a page shows inside a real window, in window points from the window's top left, its zoom, and what is open over the window. */
export interface PageFrame extends Frame { zoom: number; over?: PageCover[] }

/**
 * A window point as the page's own point, in the CSS pixels of its viewport, which is what DevTools input takes.
 * `frame` is where the page shows in the window (CapabilityRegistry.pageFrame). With none the window is the page
 * itself and the point is the page's already. A point that is not over the page (the toolbar, the tab strip, a side
 * panel) is refused as `bad_point`: DevTools cannot reach it, and window events can.
 */
export function pagePoint(frame: PageFrame | undefined, p: Point, window: number): Point {
  if (!frame) return p
  const x = p.x - frame.x, y = p.y - frame.y
  if (!(x >= 0 && y >= 0 && x < frame.width && y < frame.height)) {
    throw new ScreenRefusal('bad_point', `point ${p.x},${p.y} of window ${window} is outside its page, which shows at ${frame.x},${frame.y} ${frame.width}x${frame.height}; DevTools input reaches only the page, so use method event for this point`, {
      detail: { reason: 'outside_page', window, page: { x: frame.x, y: frame.y, width: frame.width, height: frame.height } },
    })
  }
  // What is open over the window is in front of the page there. One that does not say where it is may be anywhere.
  const cover = frame.over?.find(c => !c.frame || (p.x >= c.frame.x && p.y >= c.frame.y && p.x < c.frame.x + c.frame.width && p.y < c.frame.y + c.frame.height))
  if (cover) {
    const what = `the window's open ${cover.surface}${cover.label ? ` "${cover.label}"` : ''}`
    throw new ScreenRefusal('bad_point', `point ${p.x},${p.y} of window ${window} is ${cover.frame ? `under ${what}` : `not known to be clear of ${what}, which does not say where it is`}; DevTools input would go to the page beneath, so use method event for this point`, {
      detail: { reason: 'under_surface', window, surface: cover },
    })
  }
  return { x: Math.round(x / frame.zoom * 100) / 100, y: Math.round(y / frame.zoom * 100) / 100 }
}

/** Text held to a number of UTF-8 bytes, cut between characters. */
const heldTo = (text: string, bytes: number): string => {
  let used = 0, out = ''
  for (const ch of text) { used += Buffer.byteLength(ch); if (used > bytes) break; out += ch }
  return out
}

/** The most bytes of a cover's label a refusal carries, as the helper's cover label. */
const COVER_LABEL_BYTES = 512

/** A role or a tag that says what an element is, in the words of a refusal (namedKind). */
const NAMED_KINDS: Readonly<Record<string, string>> = {
  input: 'the input', textarea: 'the text area', textbox: 'the text box', searchbox: 'the search box', combobox: 'the combo box', select: 'the select', label: 'the label',
  button: 'the button', a: 'the link', link: 'the link', checkbox: 'the checkbox', radio: 'the radio button', switch: 'the switch', tab: 'the tab', menuitem: 'the menu item', option: 'the option',
}

/**
 * An element that a click was sent to, or was meant for, in the words of a refusal: by its kind alone. A look
 * calls the element by its role and its label, both as the page writes them (PageUnder.name). Neither is
 * repeated: the role is said in this file's words where it is one of NAMED_KINDS and is "the element" otherwise,
 * and the label is not said at all. That holds for every caller. One that may act on a page need not be one that
 * may read it, and a refusal that quoted the element would read the page out to it: the start of any element's
 * text for one selector, with nothing sent or with one click. A credential field is the password field, as a look
 * calls it. Undefined where the look named no element, as for a click at a bare point.
 */
const namedKind = (name: unknown): string | undefined => {
  if (typeof name !== 'string' || !name.trim()) return undefined
  if (name === 'the password field') return name
  const role = name.split(' "')[0]!.trim().toLowerCase()
  return Object.hasOwn(NAMED_KINDS, role) ? NAMED_KINDS[role]! : 'the element'
}

/**
 * The refusal of a click over DevTools that would not land where it is meant to, from what the page had at its
 * point before the press (PageUnder, LOOK). Nothing was sent, and the same click would be refused again. The
 * reasons and the words are the helper's for a pointer click on a ref that something covers (`covered`, with the
 * cover's role and label) and for a click at a point that is on a password field (`secure_field`, which names no
 * field). The code is the page route's for a point that DevTools must not click (`bad_point`, as `under_surface`).
 * A point outside the part of the page that shows is refused too (`out_of_view`, the reason a route by the tree
 * gives for an element that stayed out of view): a press there does not reach the element, since a real page gives
 * it to its root, so a click that went would be answered as done with the element never pressed. The point of an
 * element is its middle, and one that is outside is still outside after the page was asked to scroll it in
 * (LOCATE): no scroll reaches it. That refusal is this route's own, and it says the element by its kind alone
 * (namedKind). The words for a cover, and for a password field at the middle of the element, name the element as
 * a look does.
 * What the page said is held to its limits again here: a page answers a look with its own script.
 * Undefined when the click may go.
 */
export function clickRefusal(under: PageUnder | undefined): ScreenRefusal | undefined {
  if (!under || typeof under !== 'object') return undefined
  const name = typeof under.name === 'string' && under.name.trim() ? heldTo(under.name, 120) : undefined
  const field = 'To act on the field, name it: an intent with a selector or its label, and strategy cdp'
  if (under.away === true) {
    const kind = namedKind(under.name)
    const where = kind
      ? `the middle of ${kind} is outside the part of the page that shows and stayed there when the page was asked to scroll it into view, so a click there would not reach it; nothing was clicked. A page parks what a person is not meant to see that way. Read the page to tell, and where part of it shows, click that part at a point`
      : 'that point is outside the part of the page that shows, so a click there would not reach anything the page shows; nothing was clicked. Aim at a point inside the page'
    return new ScreenRefusal('bad_point', where, { retryable: false, detail: { reason: 'out_of_view' } })
  }
  if (under.covered === true) {
    const secure = under.secure === true
    const cover = !secure && under.cover && typeof under.cover === 'object' && typeof under.cover.role === 'string'
      ? { role: heldTo(under.cover.role, 40), label: heldTo(typeof under.cover.label === 'string' ? under.cover.label : '', COVER_LABEL_BYTES) } : undefined
    const over = secure ? 'a password field' : cover ? `${cover.role}${cover.label ? ` "${Array.from(cover.label).slice(0, 40).join('')}"` : ''}` : 'another element'
    const whose = name ?? 'the element'
    return new ScreenRefusal('bad_point', `${over} is over the middle of ${whose}, so a click there would go to it; nothing was clicked. ${secure ? field : 'Click that instead if it is what you mean'}, or scroll ${whose} clear of it`, {
      retryable: false, detail: { reason: secure ? 'secure_field' : 'covered', ...(cover ? { cover } : {}), ...(under.unread === 'frame' ? { unlooked: 'cross_origin_frame' } : {}) },
    })
  }
  if (under.secure === true) {
    return new ScreenRefusal('bad_point', `a password field is ${name ? `at the middle of ${name}, so a click there would go to it` : 'under that point'}; nothing was clicked. ${field}`, { retryable: false, detail: { reason: 'secure_field' } })
  }
  return undefined
}

/**
 * The refusal of text for a field that did not take the keyboard when it was clicked for it (TOOK): a field that is
 * disabled, or a page that keeps the keyboard where it is. Nothing was selected and nothing typed, since the text
 * would have gone to whatever has the keyboard. The click went out, so input was sent: `focusClick` is the
 * helper's word for a click that went for the keyboard, and the press and the release are counted as a page act
 * counts them. The reason is the helper's for a keyboard that another element kept (`focus_elsewhere`), and the code
 * is the one for input that was seen not to do what it was sent for. `name` is the field as a look calls it
 * (PageUnder.name), and nothing for a click at a bare point. The sentence says the field by its kind alone, never by
 * its label (namedKind).
 */
export function keyboardElsewhere(name?: string): ScreenRefusal {
  const kind = namedKind(name)
  const what = kind ? `the click on ${kind} went out and it` : 'the click at that point went out and what is there'
  return new ScreenRefusal('no_effect', `${what} did not take the keyboard, so nothing was selected and nothing was typed: the text would have gone to whatever has the keyboard. A field that is disabled takes none, and a page can keep the keyboard where it is. Read the page before sending anything else`, {
    retryable: false, detail: { reason: 'focus_elsewhere', focusClick: true, pressesSent: 1, releasesSent: 1 },
  })
}

/** A control of another kind in the words of a refusal, and the intent that fits it, where one does. */
interface ControlKind { said: string; tool?: 'click' | 'choose' | 'choose it' }
const CONTROL_KINDS: Readonly<Record<string, ControlKind>> = {
  button: { said: 'a button', tool: 'click' }, link: { said: 'a link', tool: 'click' }, checkbox: { said: 'a checkbox', tool: 'click' },
  radio: { said: 'a radio button', tool: 'click' }, switch: { said: 'a switch', tool: 'click' }, tab: { said: 'a tab', tool: 'click' },
  menuitem: { said: 'a menu item', tool: 'click' }, menuitemcheckbox: { said: 'a menu item', tool: 'click' }, menuitemradio: { said: 'a menu item', tool: 'click' },
  summary: { said: 'a summary', tool: 'click' }, select: { said: 'a select', tool: 'choose' }, option: { said: 'an option of a select', tool: 'choose it' },
  slider: { said: 'a slider' }, file: { said: 'a file input' }, color: { said: 'a colour input' },
}
const controlKind = (found: PageNotField | string): ControlKind => {
  const word = String(typeof found === 'string' ? found : found.kind)
  const kind: ControlKind = Object.hasOwn(CONTROL_KINDS, word) ? CONTROL_KINDS[word]! : { said: 'a control of another kind' }
  return typeof found !== 'string' && found.label === true ? { ...kind, said: `the label of ${kind.said}` } : kind
}
const fitting = (tool: ControlKind['tool']) => tool === 'choose' ? 'To pick one of its options, send an intent choose' : tool === 'choose it' ? 'To pick it, send an intent choose that names its select' : tool === 'click' ? 'To press it, send an intent click' : undefined

/**
 * How a field is named so that a set_field finds it: the way on of a set_field whose words found no field. A
 * selector names any field. Words find less (LOCATE): only what a page script knows to take text, and only by
 * what that element carries itself or by its label element. So the sentence does not send a caller back to the
 * label. A field that another element names (`aria-labelledby`) is not found by the words of that element, and a
 * field the page built is not found by words at all, not by the words of a label element whose control it is
 * either: a press on such a label could as well tick a box the page built.
 */
const FIELD_BY = 'To fill a field, name it by a selector. Words find only an input, a text area or an editable element, and only by what it carries itself, such as a placeholder or an aria-label, or by its label element'

/**
 * What a set_field by words says of the element that has the words, where that is not one for text (LOCATE with
 * `field`): the sentence that follows "was not found". Nothing was pressed for it. A set_field puts text into a
 * field, and the words are on something else: a button, a link, a heading. A press there would press that, and the
 * text, and the Return of a submit, would go to whatever has the keyboard afterwards.
 *
 * The element is said by its kind alone, in the words of this file (CONTROL_KINDS): no label and no role of the
 * page's is quoted, to any caller (PageNotField). A credential field is the password field, as a look names it.
 */
export function noFieldWords(found: PageNotField): string {
  const kind = found.kind ? controlKind(found) : undefined
  const has = found.secure === true ? 'the password field' : kind ? kind.said : 'another element'
  const way = fitting(kind?.tool)
  return `no field that takes text has those words. ${has} has them, and a set_field does not press it: nothing was clicked and nothing was typed. ${way ? `${way}. ` : ''}${FIELD_BY}`
}

/**
 * The refusal of a set_field whose selector names a control of another kind (LOCATE with `field`): a button, a
 * link, a checkbox, a select. It takes no text, so it is not pressed, and nothing is typed. The reason is the one
 * for an element that does not take an act, and the sentence names the kind and the intent that fits it. It quotes
 * nothing of the element either (PageNotField): the caller named it by a selector, and may not be one to read it.
 */
export function controlRefusal(found: PageNotField): ScreenRefusal {
  const kind = controlKind(found)
  const what = found.secure === true ? 'the password field' : 'the element'
  const way = fitting(kind.tool)
  return new ScreenRefusal('unavailable', `${what} is ${kind.said}, which takes no text, so a set_field does not press it: nothing was clicked and nothing was typed${way ? `. ${way}` : ''}`, {
    retryable: false, detail: { reason: 'unsupported_action' },
  })
}

/**
 * The refusal of text after a click that went for the keyboard and left it on a control of another kind (TOOK): a
 * button, a link, a checkbox. That takes no text, and the Return of a submit would press it, so nothing was
 * selected or typed and no Return was sent. The click went out and reached that control: what it did there is not
 * known, which is the reason for input that went out with its effect unknown. `kind` is the control in a word, as
 * the page says it, and `name` the element that was clicked as a look calls it (PageUnder.name), or nothing for a
 * click at a bare point. The sentence says that element by its kind alone too, never by its label (namedKind).
 */
export function keyboardOnControl(kind: string, name?: string): ScreenRefusal {
  const clicked = namedKind(name)
  const what = clicked ? `the click on ${clicked}` : 'the click at that point'
  return new ScreenRefusal('unavailable', `${what} went out and the keyboard is on ${controlKind(kind).said} after it, which takes no text, so nothing was selected, nothing was typed and no Return was sent. What the click did there is not known: read the page before sending anything else`, {
    retryable: false, detail: { reason: 'delivery_unknown', focusClick: true, pressesSent: 1, releasesSent: 1 },
  })
}

/** A call that waits for its reply. `input`: what it does to the page once it arrives (sentInput). `moves`: it is input of any kind, a pointer's move included. */
interface Pending { input?: SentInput; moves?: boolean; resolve(value: any): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout>; own?: boolean }

/**
 * What a call gets when the page is waiting on a JavaScript dialog. The same call is refused again until the dialog
 * is answered, so it is not retryable, and the sentence names what works. A call that wrote nothing the page can
 * have acted on says so by its reason, `not_sent`: one that was refused before it was written, and a read that was
 * waiting when the dialog opened.
 *
 * `raised` marks input that was written and still waiting when the dialog opened. Its reply went with the dialog,
 * so whether the page took it is not known (`delivery_unknown`). It may be what raised the dialog, and it may not:
 * a timer, or the request an earlier click started, opens one just the same, and nothing says which it was.
 */
function dialogOpen(dialog: PageDialog, raised = false): ScreenRefusal {
  const said = dialog.message ? `: "${dialog.message.length > 200 ? `${dialog.message.slice(0, 200)}…` : dialog.message}"` : ''
  const answers = dialog.type === 'beforeunload' ? 'accept to leave the page or dismiss to stay on it' : `accept or dismiss${dialog.type === 'prompt' ? ', and text to fill it in' : ''}`
  return new ScreenRefusal('dialog_open', `the page is showing a JavaScript ${dialog.type}${said}. Nothing else reaches the page until it is answered: act dialog with name ${answers}`, {
    retryable: false, detail: { reason: raised ? 'delivery_unknown' : 'not_sent', dialog, ...(raised ? { raised: true } : {}) },
  })
}

/**
 * What an answer gets when the dialog it was decided for is not the one the page shows any more. A person answered
 * that one in the window, or another call did, and the page may have opened its next: an answer that went out now
 * would land on a dialog nobody decided it for. Nothing was answered, so the caller reads and decides again.
 * `checked` is the dialog the answer was for, or nothing where the page showed none then. `open` is what it shows now.
 */
export function dialogChanged(checked: PageDialog | null | undefined, open: PageDialog | undefined): ScreenRefusal {
  const was = checked ? 'the dialog this answer was for is no longer the one the page shows' : 'the page showed no dialog when this answer was asked for'
  return new ScreenRefusal('bad_request', `${was}${open ? `: it shows a JavaScript ${open.type} now` : ''}. Nothing was answered. Read what the page shows (windows lists a dialog), then answer that`, { retryable: false, detail: { reason: 'dialog_changed', ...(open ? { dialog: open } : {}) } })
}

/**
 * The most characters of a dialog's message, and of what a prompt came filled with, that a reply, a window list or
 * a refusal carries. They are the page's words, and a page writes as many as it likes.
 */
const MOST_DIALOG_TEXT = 1_024
/** A dialog's words as they are reported: whole up to the limit, and cut there with a mark. */
function shown(text: string): string {
  const chars = Array.from(text.slice(0, MOST_DIALOG_TEXT * 2 + 2))
  return chars.length > MOST_DIALOG_TEXT ? `${chars.slice(0, MOST_DIALOG_TEXT).join('')}…` : text
}

/** True for the refusal of input that was written and waiting when a dialog opened (see dialogOpen). */
export const raisedDialog = (error: unknown): boolean => error instanceof ScreenRefusal && error.code === 'dialog_open' && error.detail?.raised === true

/** Refusals of calls that were written and waiting when a dialog opened, input or not. */
const overtaken = new WeakSet<ScreenRefusal>()
/** True for the refusal of a call whose reply a dialog took: the call was written, and the dialog opened before the page answered it. */
export const replyTaken = (error: unknown): boolean => error instanceof ScreenRefusal && overtaken.has(error)

/** Methods the browser answers itself, so they work while a page's own thread is held: by a dialog, or by a script. */
const BROWSER_SIDE = /^(Target|Browser|SystemInfo)\.|^Page\.(handleJavaScriptDialog|reload|navigate|close|getNavigationHistory)$/

/** The browser's own DevTools target, as against a page's. */
const BROWSER_TARGET = /\/devtools\/browser\//

const pause = (ms: number): Promise<void> => new Promise(resolve => { const timer = setTimeout(resolve, ms); (timer as { unref?: () => void }).unref?.() })

/** How long a browser lookup that could not tell, or could not ask the browser, stands before a call makes it again. */
const ASK_AGAIN_MS = 3_000
/** How long input that goes to a page's window by another way waits for the page's events to come on (listen). */
const LISTEN_MS = 250
/**
 * How long a call that policy has to decide waits for a browser lookup that is still running. A call that goes on
 * without the answer is refused, which costs its caller a turn, so it waits for as long as a lookup can well take.
 * That is some tens of milliseconds when everything answers, and under a second through a port forward on a machine
 * with every core busy. A browser that does not answer the question it is asked has two seconds for it, and what
 * listens on the port is read after that: this allows for the two together. A lookup that outlasts it has a tool
 * that hangs, or a browser that is slow twice.
 */
const LOOKUP_WAIT_MS = 3_000
/** Refusals of a call that was never written to the page: the connection could not be made, or a stop came first. */
const unwritten = new WeakSet<ScreenRefusal>()
/**
 * What the running call asks before it writes input to a page: the refusal of a stop that has come since it began.
 * With `every` it asks before whatever it writes, input by its name or not.
 */
const stops = new AsyncLocalStorage<{ stop: () => ScreenRefusal | undefined; every: boolean }>()
/** Refusals of input that was not written to a page because the call's `stop` said that the call is over. */
const stopped = new WeakSet<ScreenRefusal>()

/**
 * Runs `run` with `stop` asked before each piece of input it writes to a page that starts something: a button or a
 * key going down, text, a wheel, and each step of a pointer model's run. Once `stop` answers with a refusal, that
 * input is not written and the refusal is what the call ends with, with what went out before it (`combosSent`,
 * `typedChars`, `pressesSent` and `releasesSent`). Once any of that has gone out the call is not one to make again
 * whole, whatever the stop says of itself. Input that only lets go is never asked: a key or a button that went down
 * before the stop comes up.
 *
 * Input to a page goes past the helper, which is what ends input in flight in a window when its lease ends. This is
 * how a person's stop, a client's cancel or the end of the lease the input runs under ends it on a page.
 *
 * `every` is for a method that a caller sends by its name (DesktopSession.cdp): a navigation or a script is not
 * input by its name and does as much as a click, so the stop is asked before any method is written. What only lets
 * go is still not asked.
 */
export function untilStopped<T>(stop: () => ScreenRefusal | undefined, run: () => Promise<T>, every = false): Promise<T> { return stops.run({ stop, every }, run) }

/** Ends input that is about to be written with the stop of the call it is part of, when there is one. */
function refuseAfterStop(): void {
  const stop = stops.getStore()?.stop()
  if (!stop) return
  unwritten.add(stop); stopped.add(stop)
  throw stop
}

/** Whether a call presses, types, scrolls or answers a dialog, as against moving the pointer or letting go of what is held. */
function startsInput(method: string, params: Record<string, unknown>): boolean {
  // The page goes on from an answer as it does from a click.
  if (method === 'Page.handleJavaScriptDialog') return true
  if (!method.startsWith('Input.')) return false
  if (method === 'Input.dispatchMouseEvent') return params.type === 'mousePressed' || params.type === 'mouseWheel' || (params.type === 'mouseMoved' && !!params.buttons)
  if (method === 'Input.dispatchKeyEvent') return params.type !== 'keyUp'
  if (method === 'Input.dispatchTouchEvent') return params.type === 'touchStart'
  return true
}

/** Whether a call that failed may have reached the page. Not one that was never written, and not one the browser answered by refusing it. */
function mayHaveArrived(error: unknown): boolean {
  if (!(error instanceof ScreenRefusal)) return true
  if (error.code === 'dialog_open') return raisedDialog(error)
  return !unwritten.has(error) && error.code !== 'bad_request' && error.detail?.reason !== 'page_not_answering'
}

/**
 * What an act wrote to a page: how many times the mouse button went down and came up, and, under the helper's names
 * for them, how many characters of typed text (`typedChars`) and key combinations (`combosSent`) went out, and the
 * Return that confirms text (`confirmed`).
 */
export interface PageSent { pressesSent?: number; releasesSent?: number; typedChars?: number; combosSent?: number; confirmed?: 'return' }

/**
 * The refusal of an act on a page that stopped after some of its input was written. The page may have taken what
 * went out, so the same act is not one to send again: the refusal is not retryable, in the words and fields used for
 * any input whose reply was lost (`delivery_unknown`, which also keeps a caller from sending the input another way).
 * `sent` adds what went out (`steps`: the steps of a scroll that looks for text). An act that a dialog ended keeps
 * the dialog's code and sentence, and says that the rest of it was not sent.
 */
export function sentPartWay(error: unknown, sent: PageSent & { method?: string; steps?: number } = {}): ScreenRefusal {
  const refusal = error instanceof ScreenRefusal ? error : new ScreenRefusal('unavailable', error instanceof Error ? error.message : String(error))
  // A stop came before the next input was written, so nothing is in doubt: it stays the stop it is, with what went out.
  // Once a press, a character or a key combination has gone out, the same call is not one to make again whole, and
  // that holds for a cancelled call too, which says of itself that it can be made again.
  if (stopped.has(refusal)) {
    const detail: Record<string, unknown> = { ...refusal.detail, ...sent }
    const retryable = [detail.pressesSent, detail.typedChars, detail.combosSent].some(n => typeof n === 'number' && n > 0) ? false : refusal.retryable
    const kept = new ScreenRefusal(refusal.code, refusal.message, { ...(retryable !== undefined ? { retryable } : {}), detail })
    stopped.add(kept)
    return kept
  }
  const said = refusal.detail?.reason === 'delivery_unknown'
  const next = refusal.code === 'dialog_open' ? 'It opened part-way through this act, which is not one to send again whole: detail says what went out before it, and the rest was not sent. Answer the dialog, then read the page'
    : 'The input may have reached the page: read the page again before sending it again'
  return new ScreenRefusal(refusal.code, said ? refusal.message : `${refusal.message}. ${next}`, { retryable: false, detail: { ...refusal.detail, reason: 'delivery_unknown', ...sent } })
}

/**
 * What one call that presses keys or types has written so far, as the helper keeps it (Delivery in Runner.swift):
 * `left` once anything went out, and how many combinations or characters did, under the name the helper reports.
 */
interface Delivery { left: boolean; sent: number; counts?: 'combosSent' | 'typedChars' }

/** A failure as its caller gets it: as it is while nothing went out, and after that as input that stopped part-way. */
const partWay = (error: unknown, d: Delivery, method: string): unknown => d.left ? sentPartWay(error, { method, ...(d.counts ? { [d.counts]: d.sent } : {}) }) : error

/** One key's down and up exactly as given. */
function keyPair(key: string, options: { code?: string; keyCode?: number; modifiers?: number; text?: string } = {}): { type: string; key: string; code?: string }[] {
  const base = { key, ...(options.code ? { code: options.code } : {}), ...(options.keyCode ? { windowsVirtualKeyCode: options.keyCode } : {}), ...(options.modifiers ? { modifiers: options.modifiers } : {}) }
  return [{ type: options.text ? 'keyDown' : 'rawKeyDown', ...base, ...(options.text ? { text: options.text } : {}) }, { type: 'keyUp', ...base }]
}
/** The Return that confirms typed text. */
const CONFIRM = keyPair('Enter', { code: 'Enter', keyCode: 13, text: '\r' })
/** Input that was written to a page. `scroll`: it moves the view and presses nothing. `answer`: it answers a dialog. */
interface SentInput { method: string; scroll: boolean; answer?: true }

/**
 * What a call does to the page once it arrives, for when its reply is lost. Nothing for a call that only reads, and
 * nothing for a pointer move with no button held: it presses nothing, and moving there again is the same move. The
 * answer to a dialog is input like a click: the page goes on from it, and the same answer sent again would go to
 * whatever dialog the page opens next.
 */
function sentInput(method: string, params: Record<string, unknown>): SentInput | undefined {
  if (method === 'Page.handleJavaScriptDialog') return { method, scroll: false, answer: true }
  if (!method.startsWith('Input.')) return undefined
  const mouse = method === 'Input.dispatchMouseEvent' ? params.type : undefined
  if (mouse === 'mouseMoved' && !params.buttons) return undefined
  return { method, scroll: mouse === 'mouseWheel' }
}

/**
 * A call that was written to the page's socket and got no reply: it timed out, or the connection went. A call that is
 * no input (see `sentInput`) is safe to ask again. Input is not: the page may have taken the click, the keys or the
 * scroll before the reply was lost (a click that opens an alert holds its reply), so the refusal is not retryable and
 * says what to do first. It also names `delivery_unknown`, which keeps a caller from sending the same input another
 * way. A scroll is the one input that does not name it: whoever scrolls reads the page before the next step, so
 * scrolling on another way is safe. An answer to a dialog says what a read will then show: the page as it went on,
 * the dialog still open, or the next one. Nothing here applies to a call that was never written.
 */
function unanswered(input: SentInput | undefined, code: 'timeout' | 'unavailable', message: string): ScreenRefusal {
  if (!input) return new ScreenRefusal(code, message, { retryable: true })
  const next = input.answer ? 'The answer may have reached the page, which may have gone on or be showing another dialog by now: read the page again before answering again'
    : 'The input may have reached the page: read the page again before sending it again'
  return new ScreenRefusal(code, `${message}. ${next}`, { retryable: false, detail: { ...(input.scroll ? {} : { reason: 'delivery_unknown' }), method: input.method } })
}

const defaultFactory: WebSocketFactory = url => new WebSocket(url) as unknown as WebSocketLike

/** Page targets a browser lists at `http://host:port/json`. */
export async function listCdpTargets(httpUrl: string, timeoutMs = 2_000): Promise<CdpTarget[]> {
  const base = httpUrl.replace(/\/+$/, '').replace(/\/json(\/list)?$/, '')
  let response: Response
  try { response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(timeoutMs) }) } catch (error) {
    throw new ScreenRefusal('unavailable', `no DevTools endpoint at ${base}: ${error instanceof Error ? error.message : String(error)}`, { retryable: true })
  }
  if (!response.ok) throw new ScreenRefusal('unavailable', `the DevTools endpoint at ${base} answered ${response.status}`)
  const list = await response.json() as CdpTarget[]
  return Array.isArray(list) ? list.filter(t => t.type === 'page' && t.webSocketDebuggerUrl) : []
}

/**
 * A field whose value is a credential: a password box, or a field the page marks (autocomplete) for a current or new
 * password, a one-time code, a card number or a card security code. A page script says that such a field holds a
 * value and never copies the value out, however the field is shown on screen, and does not find the field by the
 * text it began with, which a text area's markup carries. The attribute marks a field, which has a value of its
 * own: an input, a text area, a control the page builds, whose value may be of any type. Editable text that carries
 * it has none, and what it holds is text on the page.
 *
 * A switch that shows the password makes a password box a text box, and nothing in the markup then says what it
 * holds. So a box that was a password box stays a credential field for the life of its document: each read notes the
 * password boxes it finds, and from the first read on a watcher notes every box whose type stops being `password`.
 * What is noted is kept with the document, under a key of this tool's own: the next connection to the page finds
 * it, and the page's own switch, or a redraw of the form, does not undo it. Once a read has kept it, a page script
 * can add to it and cannot take from it. A box that was switched before the first read is not known to have been
 * one.
 *
 * A read keeps what it notes, and sets the watcher, only where the next read will find it: under a key that has the
 * name for its description and that the page gives the same twice, in a property that held. On a document where it
 * would not be found again (a page that replaced what gives the key, or what stores it) every read would otherwise
 * leave one more property and one more watcher. There the read goes by what it finds itself and leaves nothing.
 *
 * What an earlier read kept is looked for by that name first, among the document's own symbols, and only then under
 * the key this read is given. A page can give another key each time a read asks, and the same key while one read
 * runs: what was kept is then under a key this read is not given, and it is found all the same. The document has
 * one property and one watcher, and a box that was a password box is still known. A property is listed in the order
 * it was made, so one that a page adds under that name after the first read is not taken for it.
 *
 * Evaluates to the test for one element. Run it once for each read, in the document that is read.
 */
const SECRET_FIELD = `(() => {
  const name = 'clara-screen.credential-fields', key = Symbol.for(name);
  const left = Object.getOwnPropertySymbols(document).find(s => s.description === name);
  let kept = left && document[left] || document[key];
  if (!kept) {
    const apply = Reflect.apply, has = WeakSet.prototype.has, add = WeakSet.prototype.add, seen = new WeakSet();
    kept = Object.freeze({ see: e => { apply(add, seen, [e]); }, has: e => apply(has, seen, [e]) });
    try {
      if (key.description === name && Symbol.for(name) === key) Object.defineProperty(document, key, { value: kept });
      if (document[Symbol.for(name)] === kept) new MutationObserver(changes => { for (const c of changes) if (/^password$/i.test(c.oldValue || '') && /^input$/i.test(c.target.tagName)) kept.see(c.target); })
        .observe(document, { subtree: true, attributes: true, attributeFilter: ['type'], attributeOldValue: true });
    } catch (_) { /* a document that takes no new property, or has nothing to watch with, is read by what this read finds */ }
  }
  for (const e of document.querySelectorAll('input')) if (e.type === 'password') kept.see(e);
  return e => kept.has(e) || e.type === 'password' || (e.value !== undefined && /(^|\\s)(current-password|new-password|one-time-code|cc-number|cc-csc)(\\s|$)/i.test(e.getAttribute('autocomplete') || ''));
})()`

// A progress bar can have a numeric value, including zero. Never stringify arbitrary control objects.
const PAGE_VALUE = `value => typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''`

/**
 * What an element holds as its name. A page read prints what an element holds, its `value`, as its name where
 * nothing else names it (OUTLINE): the text in a field, the words on an input that is a button, the number of a
 * slider, a progress bar or a control the page built, zero included. A target finds an element by what it holds
 * (LOCATE) only where a read names it so, so that words never go to an element their caller cannot have meant:
 *
 * - A read names the element by what it holds. It is one that a read lists (PAGE_LISTED), it has no `aria-label`
 *   and no text, and it is no credential field. A progress bar or a meter with no role is not listed, a button
 *   with a text is named by the text, and a field or a slider with a label by the label. One more is found by
 *   what it holds: an input that is a button with an `aria-label`. Its `value` is the words drawn on it
 *   (PAGE_WORDS), which a person sees whatever else names it, so they find it beside the label.
 * - Text that an element holds is a label like its other labels: what a field holds, the words on an input that
 *   is a button. A state is not: a number, and the value of a range input, which is a number written as text
 *   (PAGE_RANGE). A state finds its element by the whole of it only, and only after every element that shows the
 *   words, as a label or as its text: `0` is the button that says 0 before it is a slider at zero.
 * - Never a `value` that the element does not show (PAGE_UNSHOWN). The place of a list item in its list: a
 *   number on every `li` of every page, 0 where the page gave it none. And the form value of a button, a
 *   checkbox, a radio button and a select, which is what a form sends for them: `on` for a checkbox the page
 *   gave none. It says nothing of the element, so a read does not print it either. (An option holds one too,
 *   and a read lists no option.) What names a checkbox or a radio button with no label is its caption, the text
 *   the page shows right after it (PAGE_CAPTION).
 *
 * The `name` attribute is no label either. It is the page's own word for a control, shown nowhere, and radio
 * buttons share one. A target finds only a field that takes text by it (the `textfield` role), where it often
 * stands for a label that the page shows beside the field without linking the two: by the whole of it, after
 * every element that shows the words and after one that a number names, and before what only has the words in it.
 *
 * One thing the `name` attribute and the `value` of a checkbox or a radio button with no label still do. Words
 * that find an element which takes no press itself (PAGE_PRESSED) are given on to such a control where the page
 * ties the words to it and to nothing else: it is the one element of the page that has them as its `name`
 * attribute or as what it holds, the whole of them. `<input type="checkbox" name="terms"> I agree to the terms`
 * is found by `terms`, and a box in one table cell by the word in the next. The page shows the words, a press on
 * what shows them would do nothing, and one control is called by them. Where two elements have them, as the boxes
 * of a group share a `name`, nothing says which is meant and the element that shows the words stays. So it does
 * where it takes a press: a button or a link that says the words goes first. Against an element that a label
 * names by the whole of the words, as `alt` names a picture, the control is one more element of that rank: it is
 * taken where it comes first in the document or stands inside that element. A `value` the page did not write
 * (`on`) is not its word. With a `role` the control has to be of that role, as everything that is looked at.
 */
const PAGE_LISTED = 'a,button,input,select,textarea,[role],[contenteditable=true],h1,h2,h3,label'
/** Whether an element's `value` is one it never shows: that of a list item, a button, a select, a checkbox or a radio button. Evaluates to the function. */
const PAGE_UNSHOWN = `e => /^(li|button|select)$/i.test(e.tagName || '') || (/^input$/i.test(e.tagName || '') && /^(checkbox|radio)$/i.test(e.type || ''))`
/** Whether an element's `value` is a state written as text: a range input's. Evaluates to the function. */
const PAGE_RANGE = `e => /^input$/i.test(e.tagName || '') && /^range$/i.test(e.type || '')`
/** Whether an element's `value` is the words drawn on it: an input that is a button. Evaluates to the function. */
const PAGE_WORDS = `e => /^input$/i.test(e.tagName || '') && /^(button|submit|reset)$/i.test(e.type || '')`
/**
 * Whether an element takes a press itself, as far as a page script can tell. It is, or is inside, a link with an
 * address, a button, a control, a label, a summary, an editing host, an element the page made focusable or gave a
 * click handler in its markup, or one with a role that is pressed, or the page shows a pointer over it. A listener
 * that a script added shows in none of these. Evaluates to the function.
 */
const PAGE_PRESSED = `e => {
  for (let p = e; p; p = p.parentElement) if (typeof p.matches === 'function' && p.matches('a[href],button,input,select,textarea,summary,label,[tabindex],[contenteditable],[onclick],[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=option],[role=textbox],[role=combobox],[role=slider],[role=spinbutton]')) return true;
  return getComputedStyle(e).cursor === 'pointer';
}`
/** Whether an element is a checkbox or a radio button that nothing labels: no `aria-label` and no `<label>`. Evaluates to the function. */
const PAGE_BARE = `e => /^input$/i.test(e.tagName || '') && /^(checkbox|radio)$/i.test(e.type || '') && !e.getAttribute('aria-label') && !(e.labels && e.labels.length)`

/**
 * The caption of a checkbox or a radio button that has no label: the text right after it, where that text is the
 * page's own word for the control. A page that writes `<input type="checkbox" value="Cabin"> Cabin` shows a box
 * with its word beside it and links the two by nothing: no `<label>`, no `aria-label`. A person reads them as one,
 * so the caption names the control as a label does, in a read and for a target. Evaluates to the function, which
 * gives the caption as the page shows it, or nothing.
 *
 * The text is what follows the control up to the next element. It is the control's only where it is, in any case,
 * the whole of the `value` the page wrote on the control or of its `name` attribute. Neither names anything by
 * itself (PAGE_UNSHOWN, and the `name` attribute below), and the text alone is not enough: a page that writes the
 * word before its box has the next box's word after this one. The two together are the page saying the same
 * thing twice. A `value` the page did not write, `on`, is not its word.
 */
const PAGE_CAPTION = `e => {
  if (!(${PAGE_BARE})(e)) return '';
  let after = '';
  for (let n = e.nextSibling; n && (n.nodeType === 3 || n.nodeType === 8); n = n.nextSibling) if (n.nodeType === 3) after += n.textContent;
  after = after.replace(/\\s+/g, ' ').trim();
  const says = word => typeof word === 'string' && word.replace(/\\s+/g, ' ').trim().toLowerCase() === after.toLowerCase();
  return after && (says(e.getAttribute('value')) || says(e.getAttribute('name'))) ? after : '';
}`

/**
 * Text as it is typed on a keyboard, which is how the helper compares a query and an exact name with what a window
 * shows (AXTree.foldPunctuation): curly quotes straight, the typographic hyphens a plain "-", no-break and thin
 * spaces a plain space, direction marks gone. A page writes "Don’t save" with a curly apostrophe and "Wi-Fi" with a
 * hyphen that does not break, and no one types either. Case is kept: a query is lowered after, and an exact name
 * stays exact. Each row: the characters, and what stands for them.
 */
const FOLDS: readonly (readonly [from: string, to: string])[] = [
  ['\u2018\u2019\u201B\u2032', "'"], ['\u201C\u201D\u201F\u2033', '"'], ['\u2010\u2011\u2012\u2013\u2212', '-'], ['\u00A0\u2007\u2009\u202F', ' '], ['\u200E\u200F', ''],
]
const foldPunctuation = (text: string): string => FOLDS.reduce((t, [from, to]) => t.replace(new RegExp(`[${from}]`, 'g'), to), text)
/** The same in a page script. Evaluates to the function. */
const PAGE_FOLD = `s => s${FOLDS.map(([from, to]) => `.replace(/[${from}]/g, ${JSON.stringify(to)})`).join('')}`

/** Where a line of a page read says its element is: its last words, with `offscreen` before them when it lies outside the viewport. */
export const PLACE_AND_SIZE = /(?: offscreen)? -?\d+,-?\d+ \d+x\d+$/

/** A role as a caller writes it, as the helper reads one: in any case, with or without its AX prefix. */
const PAGE_ROLE = `role => String(role).toLowerCase().replace(/^ax/, '')`

/**
 * What a role names in a page, as a selector, by the role in lower case without its AX prefix. A text field is an
 * input that takes text. A checkbox, a radio button, a slider and a button are inputs of other kinds, each under its
 * own role, and a file or a colour input is under none: `input`, the tag, names every input.
 */
const ROLE_TAGS = `{ button: 'button,[role=button],input[type=button],input[type=submit],input[type=reset],input[type=image]', link: 'a,[role=link]', textfield: 'input${['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range', 'color'].map(type => `:not([type=${type}])`).join('')},textarea,[contenteditable=true],[role=textbox]', textarea: 'textarea,[contenteditable=true]', checkbox: 'input[type=checkbox],[role=checkbox]', radiobutton: 'input[type=radio],[role=radio]', radio: 'input[type=radio],[role=radio]', slider: 'input[type=range],[role=slider]', heading: 'h1,h2,h3,h4,h5,h6,[role=heading]', menuitem: '[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],li,a,button' }`

/**
 * Whether text can go into an element of a page, and what an element is where it cannot. Evaluates to an object of
 * functions, for a search that looks for a field (LOCATE with `field`) and for the look at what has the keyboard
 * after the click that went for it (TOOK).
 *
 * `takes`: text can go into the element. It is what the role `textfield` names (an input that takes text, a text
 * area, an element with the role `textbox`), or it is edited as text itself: an editing host, or inside one.
 * `leads`: the element is a label, or inside one, whose control takes text, so a press on it gives that control
 * the keyboard. `control` is the control of the label an element is, or is in.
 *
 * `other`: the element is known to take no text, because it is a control of another kind, and the answer is the
 * kind in a word. A button, a link with an address, a select and its options, a summary, an input that is none of
 * the text kinds (a checkbox, a radio button, a button, a range, a file, a colour), and an element with the role of
 * a button, a link, a checkbox, a radio button, a switch, a tab, a menu item, an option or a slider.
 * Nothing for any other element: a box around a field, or an element the page built, may take text or hand the
 * keyboard on to what does, and a page script cannot tell. An element that cannot be asked says nothing either.
 */
const PAGE_FIELD = `(() => {
  const text = (${ROLE_TAGS}).textfield;
  const roles = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'slider'];
  const asks = e => !!e && typeof e.matches === 'function';
  const takes = e => asks(e) && (e.isContentEditable === true || e.matches(text));
  const control = e => { const l = e && typeof e.closest === 'function' ? e.closest('label') : null; return l ? l.control : null; };
  const other = e => {
    if (!asks(e) || takes(e)) return '';
    const role = String((typeof e.getAttribute === 'function' && e.getAttribute('role')) || '').trim().toLowerCase(), tag = String(e.tagName || '').toLowerCase();
    if (roles.includes(role)) return role;
    if (tag === 'input') return { checkbox: 'checkbox', radio: 'radio', range: 'slider', file: 'file', color: 'color' }[String(e.type || '').toLowerCase()] || 'button';
    if (tag === 'a' || tag === 'area') return e.matches('[href]') ? 'link' : '';
    return tag === 'button' || tag === 'select' || tag === 'option' || tag === 'summary' ? tag : '';
  };
  return { takes, leads: e => takes(control(e)), control, other };
})()`

/**
 * What the page has at a point, as a click there would find it. Evaluates to a function of the test for a credential
 * field (SECRET_FIELD) that gives the look: `(x, y, el)`, in viewport CSS pixels, `el` being the element the click
 * is meant for, or null for a click at a bare point.
 *
 * The page's own hit test says what is on top (`elementFromPoint`), and the look goes down from there as far as a
 * page script can see: into an open shadow root, and into a frame of the page's own origin, with the point moved
 * into the frame. A frame of another origin gives a page nothing of its inside, so the look stops at the frame and
 * says so (`unread`): what the click lands on in there is not known, which is not the same as nothing being there.
 *
 * `covered`: what is on top is neither `el` nor inside it, so a click at the middle of `el` would go to that. It is
 * named by its role and its label (`cover`), the label held to 512 bytes. A credential field is never named:
 * `secure` says one is at the point, as the cover or inside `el`. `el` itself is not `secure` here: its caller
 * named it. A value is never part of a label. `name` is `el` in the words of a refusal. Inside a frame or a shadow
 * root a credential field is known by what it is now (its type, its autocomplete), since what is kept of a box that
 * was one is kept with the top document.
 *
 * A label that lies over its own control is not a cover of it: a press on the label itself, or on plain content of
 * it, goes on to the control, as a person's click on a label drawn over its field does. What takes a press itself
 * inside the label is a cover as before (a link, a button, another control, anything the page made focusable or
 * gave a pressable role), and so is the label of another element.
 *
 * Three more things at the middle of `el` are no cover of it, since a press on them is a press on `el`'s own
 * control or on what a press on `el` reaches anyway. `el` is then something that takes no press of its own (a
 * text, an icon), or a label.
 * - The control `el` is part of, and plain content of that control. The control is the nearest element around
 *   `el` that takes a press, and it counts where a press on it means one thing wherever it lands (`controls` in
 *   the script: a link, a button, the heading of a `details`, an element with the role of a button, link,
 *   checkbox, radio button, switch, tab or menu item, and a label that has a control). So the layer a button lays
 *   over its own text is the button.
 * - The control that `el` labels: the field or the box of the label that `el` is, or is plain content of.
 * - An element around `el`, where `el` takes no pointer events: the page hands every press on `el` to what is
 *   around it, as a button does that is to hear all its own clicks and has its text take none. Only what is
 *   around `el` counts. Anything else that shows through `el` there is a cover and is named, as before.
 * In each case nothing that takes a press itself may lie between: a press that would pass over the link `el` is
 * in, or land on a button inside `el`'s control, goes to something else and is a cover as before. So is what is
 * around an element whose middle is simply not on it, as with a text that wraps onto two lines, unless that is
 * its control. What a page script cannot see is a listener that a page added by script, so an element that only
 * such a listener makes pressable passes for plain here.
 *
 * `away`: the page has nothing at the point because the point is outside the viewport, where a press reaches
 * nothing the page shows. Nothing at a point inside it (a scroll bar of the page) says nothing, as before.
 */
const LOOK = `(secret => {
  const held = (s, most) => { let n = 0, out = ''; for (const ch of String(s)) { const c = ch.codePointAt(0); n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4; if (n > most) break; out += ch; } return out; };
  const words = s => String(s || '').slice(0, 4096).replace(/\\s+/g, ' ').trim();
  const attr = (e, name) => (typeof e.getAttribute === 'function' && e.getAttribute(name)) || '';
  const said = e => ({
    role: held(words(attr(e, 'role') || String(e.tagName || 'element').toLowerCase()), 40),
    label: held(words(attr(e, 'aria-label') || e.innerText || attr(e, 'alt') || attr(e, 'title') || attr(e, 'placeholder') || (e.innerText === undefined ? e.textContent : '')), 512),
  });
  const hidden = e => { try { return !!secret(e); } catch (_) { return e.type === 'password'; } };
  const takes = 'a[href],button,input,select,textarea,summary,details,embed,iframe,object,audio[controls],video[controls],img[usemap],[tabindex],[contenteditable],[onclick],[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=option],[role=textbox],[role=combobox],[role=slider],[role=spinbutton]';
  const ownLabel = (top, el) => {
    const label = typeof top.closest === 'function' ? top.closest('label') : null;
    if (!label || label.control !== el) return false;
    for (let e = top; e && e !== label; e = e.parentElement) if (typeof e.matches !== 'function' || e.matches(takes)) return false;
    return true;
  };
  const controls = 'a[href],button,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio]';
  const labels = e => /^label$/i.test(e.tagName || '') && !!e.control;
  const control = e => e.matches(controls) || labels(e);
  const plain = e => !!e && typeof e.matches === 'function' && !e.matches(takes) && !control(e);
  const ownPart = (top, el) => {
    if (typeof el.matches !== 'function') return false;
    if (labels(el)) return el.control === top;
    if (!plain(el)) return false;
    let near = el.parentElement;
    for (let i = 0; near !== top && plain(near) && i < 64; i++) near = near.parentElement;
    if (!near || typeof near.matches !== 'function') return false;
    if (near === top) {
      if (control(top)) return true;
      try { return getComputedStyle(el).pointerEvents === 'none'; } catch (_) { return false; }
    }
    if (!control(near)) return false;
    if (labels(near) && near.control === top) return true;
    for (let e = top, i = 0; e !== near; e = e.parentElement, i++) if (i >= 64 || !plain(e)) return false;
    return true;
  };
  return (x, y, el) => {
    const top = document.elementFromPoint(x, y), out = {};
    let deep = top;
    for (let i = 0; deep && i < 32; i++) {
      const root = deep.shadowRoot;
      const within = root && root.elementFromPoint(x, y);
      if (within && within !== deep && within.getRootNode() === root) { deep = within; continue; }
      if (!/^i?frame$/i.test(deep.tagName || '')) break;
      let inside = null;
      try { inside = deep.contentDocument; } catch (_) { inside = null; }
      if (!inside) { out.unread = 'frame'; break; }
      const box = deep.getBoundingClientRect(), style = getComputedStyle(deep);
      x -= box.left + deep.clientLeft + (parseFloat(style.paddingLeft) || 0);
      y -= box.top + deep.clientTop + (parseFloat(style.paddingTop) || 0);
      const within2 = inside.elementFromPoint(x, y);
      if (!within2) break;
      deep = within2;
    }
    if (!top) {
      if (!(x < 0 || y < 0 || x >= innerWidth || y >= innerHeight)) return out;
      out.away = true;
    } else if (el && el !== top && !el.contains(top) && !(deep === top && (ownLabel(top, el) || ownPart(top, el)))) {
      out.covered = true;
      if (hidden(deep) || hidden(top)) out.secure = true; else out.cover = said(deep);
    } else if (deep !== el && hidden(deep)) out.secure = true;
    if (el) { const own = said(el); out.name = hidden(el) ? 'the password field' : own.role + (own.label ? ' "' + Array.from(own.label).slice(0, 40).join('') + '"' : ''); }
    return out;
  };
})`

/**
 * Finds an element in the page and returns the centre of its box in viewport CSS pixels, scrolled into view. With
 * `look` it also says what the page has at that centre (LOOK), in the same turn of the page, for a click.
 *
 * The centre is where a press goes, so it is the centre that is brought into view: an element whose box the edge
 * of the viewport cuts with its centre outside is scrolled as one that is wholly outside is. The scroll is made at
 * once, whatever `scroll-behavior` the page sets: one that glides has moved nothing by the time the centre is
 * taken. `scrolled` says that the page was asked to scroll. A centre that is outside the viewport all the same is
 * what the look calls `away`.
 *
 * With `find` it evaluates to the element itself and scrolls nothing: for a page script that asks about the
 * element a search found (TOOK). No caller of the backend can ask for that.
 *
 * With `field` the search is for a field that text is to go into, and an element that is not one for text is not
 * pressed: the answer says so (`notField`) before anything is scrolled or looked at (PAGE_FIELD). An element that
 * words found has to take text, or to be a label, or inside one, whose control does, and no control of another
 * kind itself: a button inside the label of a field is a button. Anything else that has the words is what the
 * lookup chose and nobody named: a button, a link, a heading. An element that a selector names
 * was named by its caller, so only a control of another kind is held back there, and a label of one: a box around a
 * field, or an element the page built, is pressed, and what has the keyboard after the click is looked at (TOOK).
 * What is said of an element that is not pressed is its kind in a word, whether it is the label of that kind, and
 * whether it is a credential field: nothing that the page wrote, so no label and no role (PageNotField).
 */
const LOCATE = `(q => {
  const secret = ${SECRET_FIELD};
  const valueText = ${PAGE_VALUE};
  const unshown = ${PAGE_UNSHOWN};
  const range = ${PAGE_RANGE};
  const words = ${PAGE_WORDS};
  const caption = ${PAGE_CAPTION};
  const norm = s => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const visible = el => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  let listed = null;
  const named = e => !unshown(e) && !secret(e) && !e.getAttribute('aria-label') && !e.innerText && (listed || (listed = new Set(document.querySelectorAll('${PAGE_LISTED}')))).has(e);
  const label = el => [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('placeholder'), el.getAttribute('alt'), typeof el.value === 'string' && el.value && !range(el) && (named(el) || (words(el) && !secret(el))) ? el.value : null, caption(el) || null, el.labels && el.labels[0] && el.labels[0].innerText].filter(v => typeof v === 'string');
  let el = null;
  if (q.selector) el = document.querySelector(q.selector);
  else {
    const want = norm(q.text || q.name);
    if (!want) return null;
    const role = q.role ? (${PAGE_ROLE})(q.role) : '';
    const tags = ${ROLE_TAGS};
    const pool = Array.from(document.querySelectorAll(role && tags[role] ? tags[role] : role ? '[role=' + role + ']' : '*')).filter(visible);
    const own = e => secret(e) ? '' : norm(Array.from(e.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join(' '));
    const number = e => (typeof e.value === 'number' || range(e)) && named(e) ? norm(String(e.value)) : '';
    const fieldName = e => { const n = e.getAttribute('name'); return n && typeof e.matches === 'function' && e.matches(tags.textfield) ? norm(n) : ''; };
    const tests = [e => label(e).some(v => norm(v) === want), e => own(e) === want, e => norm(e.innerText) === want, e => number(e) === want, e => fieldName(e) === want, e => label(e).some(v => norm(v).includes(want)), e => own(e).includes(want), e => norm(e.innerText).includes(want)];
    let rank = 0;
    for (const t of tests) {
      const hits = pool.filter(t);
      if (hits.length) { el = hits.reduce((a, b) => (a.contains(b) ? b : a)); break; }
      rank += 1;
    }
    if (el && !(${PAGE_PRESSED})(el)) {
      const has = e => norm(e.getAttribute('name')) === want || (!secret(e) && norm(valueText(e.value)) === want);
      const held = pool.filter(has);
      if (held.length === 1 && (${PAGE_BARE})(held[0]) && (norm(held[0].getAttribute('name')) === want || held[0].getAttribute('value') !== null) && (rank || el.contains(held[0]) || pool.indexOf(held[0]) < pool.indexOf(el))) el = held[0];
    }
  }
  if (!el) return null;
  if (q.find) return el;
  const look = ${LOOK}(secret);
  if (q.field) {
    const field = ${PAGE_FIELD};
    const own = field.other(el), kind = own || (field.takes(el) ? '' : field.other(field.control(el)));
    if (q.selector ? kind : own || !(field.takes(el) || field.leads(el))) {
      const b = el.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2;
      return { x, y, frame: { x: b.left, y: b.top, width: b.width, height: b.height }, tag: el.tagName.toLowerCase(), notField: { ...(kind ? { kind } : {}), ...(kind && !own ? { label: true } : {}), ...(secret(el) ? { secure: true } : {}) } };
    }
  }
  let r = el.getBoundingClientRect();
  const away = b => { const x = b.left + b.width / 2, y = b.top + b.height / 2; return x < 0 || y < 0 || x >= innerWidth || y >= innerHeight; };
  const scrolled = away(r);
  if (scrolled) { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); r = el.getBoundingClientRect(); }
  const found = { x: r.left + r.width / 2, y: r.top + r.height / 2, frame: { x: r.left, y: r.top, width: r.width, height: r.height }, tag: el.tagName.toLowerCase(), text: (el.innerText || (secret(el) ? '' : valueText(el.value)) || '').slice(0, 120), ...(secret(el) ? { secure: true } : {}), ...(scrolled ? { scrolled: true } : {}) };
  if (q.look) found.under = look(found.x, found.y, el);
  return found;
})`

/** How long a field that was clicked for the keyboard has to take it, and how often the page is asked meanwhile. */
const KEYBOARD_WAIT_MS = 250, KEYBOARD_STEP_MS = 50

/**
 * Whether the click that was to take the keyboard to a field did, asked right after the click and before anything
 * is selected or typed. Evaluates to a function of the search that found the field (as LOCATE takes it; null for a
 * click at a bare point) and of the click's point. It answers true, with what the field holds selected so that
 * inserted text replaces it, or false, with nothing selected.
 *
 * The field has the keyboard when the page's active element is the element the search found, or is inside it. With
 * no search the field is what the page has at the point. Three more count, because a click there puts the keyboard
 * nowhere else: the element at the point, where the search found something around it; the editing host that the
 * element at the point is part of; and the control of a label that either of them is, or is in.
 *
 * The page is asked as a click's look asks it (LOOK): where the element at the point and the active element are one
 * and the same shadow host, or frame of the page's own origin, the same is asked inside it. So a field in there that
 * is disabled does not pass for the one beside it that has the keyboard. A frame of another origin shows a page
 * nothing of its inside: the keyboard is in the frame, and no more can be told.
 *
 * A page with nothing active, or with a body active that is not edited as a whole, has the keyboard nowhere. A
 * field that is disabled leaves it there, or leaves it where it was. A page can hand the keyboard on a moment
 * after the click, as one does that builds the field when it is clicked: the page is asked again at short steps
 * (KEYBOARD_STEP_MS) until the field has the keyboard, and the answer is no once KEYBOARD_WAIT_MS have gone by.
 *
 * A third answer, `{ other }`: what was clicked has the keyboard and is known to take no text, because it is a
 * control of another kind (PAGE_FIELD), named in a word. A button that was pressed keeps the keyboard, and so
 * does a link or a checkbox. Text would go nowhere there and the Return of a submit would press the control again,
 * so nothing is selected. It is asked again like a no, since a control can hand the keyboard on to a field. What a
 * page script cannot see into has the keyboard as before: a frame of another origin, and the host of a closed
 * shadow root, which is a plain element to a script.
 */
const TOOK = `((q, x, y) => {
  const el = q ? ${LOCATE}(Object.assign({}, q, { find: true })) : null;
  const other = ${PAGE_FIELD}.other;
  const took = () => {
    let at = document.elementFromPoint(x, y), has = document.activeElement, px = x, py = y;
    for (let i = 0; at && has && at === has && i < 32; i++) {
      const root = at.shadowRoot;
      if (root) {
        const within = root.elementFromPoint(px, py), active = root.activeElement;
        if (!within || !active || within === at || within.getRootNode() !== root) break;
        at = within; has = active; continue;
      }
      if (!/^i?frame$/i.test(at.tagName || '')) break;
      let inside = null;
      try { inside = at.contentDocument; } catch (_) { inside = null; }
      if (!inside) break;
      const box = at.getBoundingClientRect(), style = getComputedStyle(at);
      px -= box.left + at.clientLeft + (parseFloat(style.paddingLeft) || 0);
      py -= box.top + at.clientTop + (parseFloat(style.paddingTop) || 0);
      const within = inside.elementFromPoint(px, py), active = inside.activeElement;
      if (!within || !active) break;
      at = within; has = active;
    }
    const page = has && has.ownerDocument;
    if (!has || (page && (has === page.body || has === page.documentElement) && has.isContentEditable !== true)) return false;
    const holds = e => !!e && (e === has || e.contains(has));
    const control = e => { const l = e && typeof e.closest === 'function' ? e.closest('label') : null; return l ? l.control : null; };
    if (!(holds(el) || holds(at) || (has.isContentEditable === true && !!at && has.contains(at)) || holds(control(el)) || holds(control(at)))) return false;
    const kind = other(has);
    return kind ? { other: kind } : true;
  };
  const select = () => { const e = document.activeElement; if (e && typeof e.select === "function") e.select(); else if (e && e.isContentEditable) document.execCommand("selectAll"); return true; };
  let last = took();
  if (last === true) return select();
  return new Promise(done => {
    let waited = 0;
    const again = () => { last = took(); if (last === true) return done(select()); waited += ${KEYBOARD_STEP_MS}; if (waited >= ${KEYBOARD_WAIT_MS}) return done(last); setTimeout(again, ${KEYBOARD_STEP_MS}); };
    setTimeout(again, ${KEYBOARD_STEP_MS});
  });
})`

/**
 * Interactive elements of a page, one per line, in the shape of an AX read. A credential field is `secure filled` or
 * `secure empty`, never its value. Its value cannot name it as another field's does, so when nothing else names it,
 * its label does. An element that lies outside the viewport says `offscreen` before its place, as a line of an AX
 * read does: a target by its name is scrolled into view first. A role attribute is shown to 40 characters: a longer
 * one would take the bytes of the elements after it.
 *
 * An element with no `aria-label` and no text is named by what it holds: the text in a field, the words on an
 * input that is a button, the number of a slider or a progress bar, zero included. Not by a `value` that it never
 * shows (PAGE_UNSHOWN): the place of a list item in its list, the form value of a button, a checkbox, a radio
 * button or a select. Such an element has no name where nothing else names it. A checkbox or a radio button with
 * no label is named by its caption, the text right after it where that is the page's own word for it (PAGE_CAPTION).
 *
 * The filters are applied to every element before the cut, and they compare as the helper's do (PAGE_FOLD, PAGE_ROLE).
 * `query` is text in what a line says of its element: the role, the name, whole even where the line cuts it, and
 * the words for a credential field. Never in the place and size, which are numbers on every line: a wait for `24`
 * would be answered by any element 24 points high. `role` is a role as LOCATE takes it or a tag name. `exactName`
 * is the whole name in the same case, and an empty one names nothing. `lines` are the first that fit in `maxBytes`,
 * and `total` counts every element that passed the filters.
 *
 * This reads the top document's own tree: nothing inside a frame or a shadow root is listed, and LOCATE finds
 * nothing there. A read that goes into them must take its test from SECRET_FIELD and never from the markup alone:
 * run it in each frame's document, since what is kept of a password box is kept with its document, and note and
 * watch the boxes of each shadow root as well, since neither `querySelectorAll` nor the watcher crosses into one.
 */
const OUTLINE = `(o => {
  const secret = ${SECRET_FIELD};
  const valueText = ${PAGE_VALUE};
  const unshown = ${PAGE_UNSHOWN};
  const caption = ${PAGE_CAPTION};
  const tags = ${ROLE_TAGS};
  const fold = ${PAGE_FOLD};
  const bytes = s => { let n = 0; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 0x80) n += 1; else if (c < 0x800) n += 2; else if (c >= 0xd800 && c < 0xdc00) { n += 4; i++; } else n += 3; } return n; };
  const role = o.role ? (${PAGE_ROLE})(o.role) : '';
  if (role && !/^[a-z0-9_-]+$/.test(role)) return { lines: [], total: 0 };
  const kind = role ? tags[role] || role + ',[role=' + role + ']' : '';
  const query = o.query ? fold(String(o.query)).toLowerCase() : '';
  const exact = typeof o.exactName === 'string' ? fold(o.exactName) : null;
  const wide = globalThis.innerWidth, high = globalThis.innerHeight;
  const lines = [], cuts = []; let total = 0, used = 0;
  for (const e of document.querySelectorAll('${PAGE_LISTED}')) {
    const r = e.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    if (kind && !e.matches(kind)) continue;
    const hidden = secret(e);
    const name = (e.getAttribute('aria-label') || e.innerText || (hidden ? '' : unshown(e) ? caption(e) : valueText(e.value)) || e.getAttribute('placeholder') || (hidden && e.labels && e.labels[0] && e.labels[0].innerText) || '').replace(/\\s+/g, ' ').trim();
    if (exact !== null && (!exact || fold(name) !== exact)) continue;
    const label = name.length > 80 ? Array.from(name.slice(0, 162)).slice(0, 80).join('') : name;
    const cut = label.length < name.length;
    const kindOf = (e.getAttribute('role') || e.tagName.toLowerCase()).replace(/\\s+/g, ' ');
    const said = (kindOf.length > 40 ? Array.from(kindOf.slice(0, 82)).slice(0, 40).join('') : kindOf) + ' "' + label.replace(/"/g, "'") + (cut ? '…' : '') + '"' + (hidden ? e.value ? ' secure filled' : ' secure empty' : '');
    if (query && !fold(said).toLowerCase().includes(query) && !fold(name).toLowerCase().includes(query)) continue;
    const away = r.top + r.height < 0 || r.top > high || r.left + r.width < 0 || r.left > wide;
    const line = said + (away ? ' offscreen ' : ' ') + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height);
    total += 1;
    const size = bytes(line) + (lines.length ? 1 : 0);
    if (lines.length === total - 1 && used + size <= o.maxBytes) { if (cut) cuts.push(lines.length); lines.push(line); used += size; }
  }
  return { lines, total, cuts };
})`

/** Whether text is on the page and inside the viewport, and how far the nearest scroller has scrolled. */
const TEXT_STATE = `((want, selector) => {
  const norm = s => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const w = norm(want);
  const root = (selector && document.querySelector(selector)) || document.scrollingElement || document.documentElement;
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  let present = false, visible = false;
  const box = root === document.scrollingElement || root === document.documentElement ? { top: 0, left: 0, bottom: innerHeight, right: innerWidth } : root.getBoundingClientRect();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!norm(n.textContent).includes(w)) continue;
    const el = n.parentElement; if (!el) continue;
    present = true;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1 && r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= 0 && r.bottom <= innerHeight) { visible = true; break; }
  }
  const b = root.getBoundingClientRect ? root.getBoundingClientRect() : { left: 0, top: 0, width: innerWidth, height: innerHeight };
  const page = root === document.scrollingElement || root === document.documentElement;
  return { present, visible, scrollTop: root.scrollTop, scrollLeft: root.scrollLeft, x: page ? innerWidth / 2 : b.left + b.width / 2, y: page ? innerHeight / 2 : b.top + b.height / 2 };
})`

const CURSOR = `((x, y) => {
  let c = document.getElementById('__clara_screen_cursor');
  if (!c) {
    c = document.createElement('div'); c.id = '__clara_screen_cursor';
    c.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;width:22px;height:22px;left:0;top:0;margin:0;padding:0';
    c.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 22 22"><polygon points="0,0 0,18 4,14 8,21 11,19 7,12 13,12" fill="#0f0f12" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    (document.body || document.documentElement).appendChild(c);
  }
  c.style.transform = 'translate(' + x + 'px,' + y + 'px)';
})`

const CROP_JPEG = `(async (b64, x, y, w, h, quality) => {
  const bytes = typeof Uint8Array.fromBase64 === 'function'
    ? Uint8Array.fromBase64(b64)
    : Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  try {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2d context unavailable');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, -x, -y);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    const out = new Uint8Array(await blob.arrayBuffer());
    if (typeof out.toBase64 === 'function') return out.toBase64();
    let s = '';
    for (let i = 0; i < out.length; i += 8192) s += String.fromCharCode(...out.subarray(i, i + 8192));
    return btoa(s);
  } finally {
    bitmap.close();
  }
})`

export class CdpBackend implements CapabilityBackend {
  readonly id = 'cdp' as const
  readonly surface: SurfaceTarget
  /** The bundle id the host gave for this target, if it gave one. browser() is what policy goes by. */
  readonly bundle?: string
  readonly wsUrl: string
  title: string
  private identify: NonNullable<CdpOptions['identify']>
  private identity?: Promise<BrowserIdentity>
  /** Set once a lookup has come back unable to tell: from when the next call makes it again. */
  private askAgainAt?: number
  /** What the last lookup to come back found. */
  private found?: BrowserIdentity
  /** The lookup calls are waiting on, and since when. */
  private awaited?: { lookup: Promise<BrowserIdentity>; since: number }
  /** Ends the lookup that is running, if one is. */
  private lookupStop?: AbortController
  private socket?: WebSocketLike
  private opening?: Promise<void>
  private next = 0
  private pending = new Map<number, Pending>()
  private factory: WebSocketFactory
  private timeoutMs: number
  private connectTimeoutMs: number
  private stallMs: number
  private lastError?: string
  private openDialog?: PageDialog
  /** Whether the open dialog came of something this connection sent (see dialogRaisedHere). */
  private raisedHere = false
  /** True while the page goes on from an answer to a dialog: what it opens next came of that answer. */
  private goingOn = false
  /** The dialog that an answer was last written for (see dialogAnswerUnseen). */
  private answerOut?: PageDialog
  /** The dialog that answerDialog is answering, from before the answer is written until the page has gone on from it. */
  private answerGoing?: PageDialog
  /** What the open prompt came filled with, whole: an accept that gives no text returns it, however much of it is reported. */
  private promptDefault?: string
  private dialogClosed: (() => void)[] = []
  /** Settles when the page has answered Page.enable: until then nothing says its own thread is running. */
  private answering?: Promise<void>
  private answers = false
  /** Until when listen() does not wait again for a page that could not be reached, or did not answer, last time. */
  private listenAgainAt = 0
  private askedAt = 0
  private stalled = false
  private lastView?: { width: number; height: number; scale: number }

  constructor(options: CdpOptions) {
    this.wsUrl = options.wsUrl
    this.surface = options.surface ?? 'headless-cdp'
    if (options.bundle) this.bundle = options.bundle
    this.identify = options.identify ?? ((wsUrl, browserPid, stop) => identifyBrowser(wsUrl, browserPid, stop ? machineProbe(undefined, undefined, stop) : localProbe))
    this.title = options.title ?? ''
    this.factory = options.webSocket ?? defaultFactory
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.connectTimeoutMs = options.connectTimeoutMs ?? 3_000
    this.stallMs = options.stallMs ?? Math.min(1_500, this.timeoutMs)
  }

  /** The first page target the browser at `httpUrl` lists, or the one whose url or title contains `match`. */
  static async discover(httpUrl: string, options: Omit<CdpOptions, 'wsUrl'> & { match?: string } = {}): Promise<CdpBackend> {
    const targets = await listCdpTargets(httpUrl)
    const target = options.match ? targets.find(t => t.url.includes(options.match!) || t.title.includes(options.match!)) : targets[0]
    if (!target?.webSocketDebuggerUrl) throw new ScreenRefusal('no_window', `no page target at ${httpUrl}${options.match ? ` matching ${options.match}` : ''}`)
    return new CdpBackend({ ...options, wsUrl: target.webSocketDebuggerUrl, title: options.title ?? target.title })
  }

  get connected(): boolean { return this.socket !== undefined }

  connect(): Promise<void> {
    if (this.socket) return Promise.resolve()
    return this.opening ??= new Promise<void>((resolve, reject) => {
      let socket: WebSocketLike
      const failed = (message: string) => {
        clearTimeout(timer)
        this.opening = undefined
        this.lastError = message
        const refusal = new ScreenRefusal('unavailable', `the DevTools target at ${this.wsUrl} is not reachable: ${message}`, { retryable: true })
        unwritten.add(refusal)
        reject(refusal)
      }
      const timer = setTimeout(() => { try { socket?.close() } catch { /* already gone */ } failed('connect timed out') }, this.connectTimeoutMs)
      try { socket = this.factory(this.wsUrl) } catch (error) { failed(error instanceof Error ? error.message : String(error)); return }
      socket.addEventListener('open', () => {
        clearTimeout(timer); this.socket = socket; this.opening = undefined; this.lastError = undefined
        // The browser's own target has no page to watch, and nothing holds it.
        this.answers = BROWSER_TARGET.test(this.wsUrl); this.answering = undefined; this.stalled = false; this.listenAgainAt = 0
        resolve()
      })
      socket.addEventListener('error', event => { if (this.socket !== socket) failed(String(event?.message ?? 'socket error')) })
      socket.addEventListener('close', () => {
        if (this.socket !== socket) { failed('closed'); return }
        this.socket = undefined
        this.lastError = 'closed'
        this.openDialog = undefined
        for (const p of [...this.pending.values()]) p.reject(unanswered(p.input, 'unavailable', 'the DevTools connection closed'))
      })
      socket.addEventListener('message', event => this.receive(event?.data))
    })
  }

  /**
   * Closes the connection, and sends nothing as it does. A dialog that is still open stays with the page: an answer
   * to it is input, and whether a caller may send that is not the connection's to say. A session that is leaving
   * dismisses what its caller may, before it closes anything (DesktopSession.leaveDialogs). Only the connection
   * that saw a dialog open can answer it over DevTools, so after this a person answers it in the browser window,
   * or Page.reload clears it.
   */
  close(): void {
    this.lookupStop?.abort()
    const s = this.socket
    this.socket = undefined
    this.openDialog = undefined
    try { s?.close() } catch { /* already gone */ }
  }

  /**
   * Turns the page's events on, before the first call on a connection: a dialog can be answered only by a
   * connection that was watching when it opened. The reply also says the page's own thread is running. A page
   * held by a dialog from before this connection never sends it.
   */
  private watch(socket: WebSocketLike): void {
    const id = ++this.next
    this.askedAt = Date.now()
    this.answering = new Promise<void>(resolve => {
      const done = () => { this.pending.delete(id); if (this.socket === socket) this.answers = true; resolve() }
      this.pending.set(id, { resolve: done, reject: done, own: true })
    })
    socket.send(JSON.stringify({ id, method: 'Page.enable', params: {} }))
  }

  /**
   * Turns the page's events on for input that is about to go to the page's window by another way: window events,
   * accessibility. A dialog that such input raises is heard, and can be answered, only by a connection that was
   * watching when it opened, and a connection that has sent the page nothing is not watching. This connects where
   * there is no connection and asks for the events as the first call on a connection does. Nothing else is
   * written. It waits for the page's answer only briefly and never refuses: the input does not go through the
   * page, so a page that cannot be reached, or is held and does not answer, does not hold the input back, and is
   * not waited for again for a few seconds.
   */
  async listen(): Promise<void> {
    if (this.answers || this.openDialog || Date.now() < this.listenAgainAt) return
    const patience = pause(Math.min(this.stallMs, LISTEN_MS))
    try {
      await Promise.race([this.connect(), patience])
      if (this.socket && !this.answers) {
        if (!this.answering) this.watch(this.socket)
        await Promise.race([this.answering, patience])
      }
    } catch { /* not reachable now: a call that goes to the page says so */ }
    if (!this.answers) this.listenAgainAt = Date.now() + ASK_AGAIN_MS
  }

  /** The JavaScript dialog the page is waiting on, if this connection saw one open. */
  get dialog(): PageDialog | undefined { return this.openDialog }

  /**
   * Whether the open dialog is taken to have come of something this connection sent: input it had written was
   * waiting on the page when the dialog opened, or the page was going on from an answer to the dialog before it.
   * A pointer's move counts here, though it presses nothing: a page can open a dialog as the pointer comes over an
   * element. False for one that opened with no input in flight, which the page raised by itself or a person raised
   * in the browser window. A read that was waiting does not make a dialog this connection's.
   */
  get dialogRaisedHere(): boolean { return this.openDialog !== undefined && this.raisedHere }

  /**
   * Whether an answer to the open dialog was written and the dialog was not seen to close: the reply was lost, so
   * the answer may have landed and may not. A second answer could go against the first, or go to a dialog the page
   * opened since, so one that only tidies up after a caller is not sent.
   */
  get dialogAnswerUnseen(): boolean { return this.openDialog !== undefined && this.answerOut === this.openDialog }

  private event(method: string, params: Record<string, any>): void {
    if (method === 'Page.javascriptDialogOpening') {
      const type = ['alert', 'confirm', 'prompt', 'beforeunload'].includes(params.type) ? params.type as PageDialog['type'] : 'alert'
      this.promptDefault = type === 'prompt' ? String(params.defaultPrompt ?? '') : undefined
      const dialog: PageDialog = { type, message: shown(String(params.message ?? '')), ...(this.promptDefault !== undefined ? { defaultPrompt: shown(this.promptDefault) } : {}) }
      const waiting = [...this.pending.values()].filter(p => !p.own)
      this.openDialog = dialog
      this.raisedHere = this.goingOn || waiting.some(p => p.moves)
      // The page answers nothing more until the dialog is answered, so what was waiting on it ends here. Input that
      // was waiting went out and may be what raised the dialog. A read that was waiting is not said to have.
      for (const p of waiting) {
        const refusal = dialogOpen(dialog, p.input !== undefined)
        overtaken.add(refusal)
        p.reject(refusal)
      }
    } else if (method === 'Page.javascriptDialogClosed') {
      this.openDialog = undefined
      for (const done of this.dialogClosed.splice(0)) done()
    }
  }

  private receive(data: unknown): void {
    let message: any
    try { message = JSON.parse(typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer).toString('utf8')) } catch { return }
    if (typeof message?.method === 'string' && message.id === undefined) { this.event(message.method, message.params ?? {}); return }
    const pending = typeof message?.id === 'number' ? this.pending.get(message.id) : undefined
    if (!pending) return
    if (message.error) {
      // The browser had no dialog to give an answer to. The one this connection held is gone: an answer whose reply
      // was lost had landed, or a person answered it in the window. Held on to, it would refuse every later call.
      if (pending.own && /no dialog is showing/i.test(String(message.error.message ?? ''))) {
        this.openDialog = undefined
        this.answerOut = undefined
        for (const done of this.dialogClosed.splice(0)) done()
      }
      pending.reject(new ScreenRefusal('bad_request', `CDP ${message.error.message ?? JSON.stringify(message.error)}`, { detail: { cdp: message.error } }))
    } else pending.resolve(message.result ?? {})
  }

  /**
   * Any CDP method. The plumbing escape hatch for everything this class has no name for. With `reply` false the call
   * is written and its answer is not waited for: that is how a key comes up while the page is not answering.
   */
  async send<T = any>(method: string, params: Record<string, unknown> = {}, reply = true): Promise<T> {
    await this.connect()
    // A failed chord may owe key releases even while a dialog holds the page.
    const releasing = !reply && method === 'Input.dispatchKeyEvent' && params.type === 'keyUp'
    if (!releasing && method !== 'Page.handleJavaScriptDialog') {
      if (this.openDialog) throw dialogOpen(this.openDialog, false)
      if (!this.answers) {
        if (!this.answering && this.socket) this.watch(this.socket)
        if (!BROWSER_SIDE.test(method)) await this.awake()
      }
    }
    if (!this.socket) throw new ScreenRefusal('unavailable', 'the DevTools connection closed', { retryable: true })
    // Asked last, with nothing to wait for between the answer and the write.
    if (startsInput(method, params) || (stops.getStore()?.every === true && !method.startsWith('Input.'))) refuseAfterStop()
    // Once written, an answer may land whether or not its reply is seen (dialogAnswerUnseen).
    if (method === 'Page.handleJavaScriptDialog') this.answerOut = this.openDialog
    const socket = this.socket
    const input = sentInput(method, params)
    // Input that is written is what the act or intent it is part of answers as `sent`, whatever comes of it: counted
    // here, as it goes, and not where its reply comes off the socket, which is not the caller's turn.
    if (!reply) { socket.send(JSON.stringify({ id: ++this.next, method, params })); if (input) noteSent(); return undefined as T }
    const id = ++this.next
    return new Promise<T>((resolve, reject) => {
      const settle = () => { this.pending.delete(id); clearTimeout(timer) }
      const timer = setTimeout(() => { settle(); reject(unanswered(input, 'timeout', `CDP ${method} did not answer within ${Math.round(this.timeoutMs / 1000)} s`)) }, this.timeoutMs)
      // The answer to one dialog is not ended by the next one opening: the browser replies to it whatever the page does.
      this.pending.set(id, { ...(input ? { input } : {}), ...(method.startsWith('Input.') ? { moves: true } : {}), resolve: v => { settle(); resolve(v) }, reject: e => { settle(); reject(e) }, timer, ...(method === 'Page.handleJavaScriptDialog' ? { own: true } : {}) })
      socket.send(JSON.stringify({ id, method, params }))
      if (input) noteSent()
    })
  }

  /**
   * Waits, briefly, for a page that has answered nothing on this connection to show that its own thread is running.
   * Once that wait has run out, the next call asks the page again, with little patience: a page that was held may
   * have been let go since, and one that is free answers at once.
   */
  private async awake(): Promise<void> {
    const patience = this.stalled ? Math.min(this.stallMs, 250) : this.stallMs
    await Promise.race([this.answering, pause(this.askedAt + patience - Date.now())])
    if (this.openDialog) throw dialogOpen(this.openDialog, false)
    if (this.answers || !this.socket) return
    this.stalled = true
    this.answering = undefined
    throw new ScreenRefusal('timeout', 'the page is not answering DevTools. It may be busy for a moment, so try again. If it stays so, a dialog that was open before this connection or a script that never yields is holding it: DevTools can answer only a dialog it saw open, so answer that one in the browser window, or reload the page (cdp Page.reload)', {
      retryable: true, detail: { reason: 'page_not_answering' },
    })
  }

  /**
   * Which app serves this page, for policy: the bundle id the host gave, else what identifyBrowser() finds on this
   * machine. Never asked of the page itself. An answer is kept for the life of this backend. A lookup that could
   * not tell (`undecided`), or could not ask the browser (`unasked`), stands for a few seconds, so that a burst of
   * calls does not repeat a lookup that is failing slowly, and the first call after that makes it again. This waits
   * for the lookup however long it takes: a call that policy decides asks browserNow().
   */
  browser(): Promise<BrowserIdentity> {
    if (this.identity && (this.askAgainAt === undefined || Date.now() < this.askAgainAt)) return this.identity
    this.askAgainAt = undefined
    const stop = this.lookupStop = new AbortController()
    const asked = this.identity = (async (): Promise<BrowserIdentity> => {
      if (this.bundle) return { bundle: this.bundle }
      try { return await this.identify(this.wsUrl, () => this.browserPid(stop.signal), stop.signal) } catch (error) { return { reason: error instanceof Error ? error.message : String(error), undecided: true } }
    })()
    void asked.then(found => {
      if (this.lookupStop === stop) this.lookupStop = undefined
      if (this.identity !== asked) return
      this.found = found
      if (found.undecided || found.unasked) this.askAgainAt = Date.now() + ASK_AGAIN_MS
    })
    return asked
  }

  /**
   * browser(), for a call that policy has to decide now. A lookup that is still running is waited for, but only
   * until it has had LOOKUP_WAIT_MS from the first call that waited on it. Past that the call goes on with what the
   * last lookup found, or with no more than `undecided` when this is the first, and the lookup runs on: its answer
   * is there for the next call. So no call hangs on a slow lookup, and none takes a missing answer for one. When
   * the last lookup left an answer for now (`unasked`), the page is held as an unidentified one already and
   * nothing is waited for.
   */
  async browserNow(): Promise<BrowserIdentity> {
    const lookup = this.browser()
    if (this.awaited?.lookup !== lookup) this.awaited = { lookup, since: Date.now() }
    const left = this.found && !this.found.undecided ? 0 : this.awaited.since + LOOKUP_WAIT_MS - Date.now()
    const soFar = (): BrowserIdentity => this.found ?? { reason: 'the browser lookup has not answered yet', undecided: true }
    // An answer that is already there comes first, since it was asked for first.
    if (left <= 0) return Promise.race([lookup, Promise.resolve().then(soFar)])
    let timer: ReturnType<typeof setTimeout> | undefined
    try { return await Promise.race([lookup, new Promise<BrowserIdentity>(resolve => { timer = setTimeout(() => resolve(soFar()), left) })]) } finally { clearTimeout(timer) }
  }

  /**
   * The browser's own process id, from the browser target next to this page. Undefined when the browser answers
   * and does not say. Throws when it could not be asked, which says nothing about it either way. `stop` ends the
   * asking.
   */
  private async browserPid(stop?: AbortSignal): Promise<number | undefined> {
    const at = new URL(this.wsUrl)
    let version: { webSocketDebuggerUrl?: unknown } | undefined
    try {
      const response = await fetch(`${at.protocol === 'wss:' ? 'https:' : 'http:'}//${at.host}/json/version`, { signal: AbortSignal.any([AbortSignal.timeout(2_000), ...(stop ? [stop] : [])]) })
      const text = await response.text()
      try { version = response.ok ? JSON.parse(text) : undefined } catch { /* an answer, and not one that names a browser target */ }
    } catch (error) {
      const cause = (error as { cause?: { code?: string } })?.cause?.code ?? (error instanceof Error ? error.name : String(error))
      throw new Error(`the DevTools endpoint did not answer (${cause})`)
    }
    let path: string
    try { path = new URL(String(version?.webSocketDebuggerUrl ?? '')).pathname } catch { return undefined }
    // Its path on our own host: a reply never chooses where this connects.
    const browser = new CdpBackend({ wsUrl: `${at.protocol}//${at.host}${path}`, webSocket: this.factory, timeoutMs: 2_000, connectTimeoutMs: 2_000 })
    const stopped = (): void => browser.close()
    stop?.addEventListener('abort', stopped, { once: true })
    try {
      const reply = await browser.send<{ processInfo?: { type?: string; id?: number }[] }>('SystemInfo.getProcessInfo')
      const pid = Array.isArray(reply.processInfo) ? reply.processInfo.find(p => p?.type === 'browser')?.id : undefined
      return Number.isInteger(pid) ? pid : undefined
    } catch (error) {
      // A browser that has no such method has answered.
      if (error instanceof ScreenRefusal && error.code === 'bad_request') return undefined
      throw error
    } finally { stop?.removeEventListener('abort', stopped); browser.close() }
  }

  async health(): Promise<BackendHealth> {
    const base = { id: this.id, surface: this.surface, checkedAt: Date.now() }
    try {
      await this.connect()
      const browser = await this.browser()
      const identity = browser.bundle ? { bundle: browser.bundle } : { unidentified: browser.reason ?? 'unknown', ...(browser.undecided ? { undecided: true } : {}), ...(browser.unasked ? { unasked: true } : {}) }
      return { ...base, available: true, detail: { wsUrl: this.wsUrl, ...identity, ...(this.openDialog ? { dialog: this.openDialog } : {}) } }
    } catch (error) {
      return { ...base, available: false, reason: this.lastError ?? (error instanceof Error ? error.message : String(error)), detail: { wsUrl: this.wsUrl } }
    }
  }

  // Observation

  /** Runtime.evaluate, by value. A page exception is a `bad_request` refusal. */
  async evaluate<T = unknown>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new ScreenRefusal('bad_request', `the page threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'exception'}`)
    return r.result?.value as T
  }

  /**
   * `clip` is a rect of the viewport in CSS pixels; the image is that rect at the page's own device scale.
   * Note: passing `clip` to Chromium's Page.captureScreenshot mutates device emulation and view size during capture,
   * which visibly shifts headed windows. Prefer unclipped capture + offscreen crop (as CdpVlaSurface does) for live tabs.
   */
  async screenshot(options: { format?: 'jpeg' | 'png'; quality?: number; clip?: Frame } = {}): Promise<Uint8Array> {
    const format = options.format ?? 'jpeg'
    const r = await this.send('Page.captureScreenshot', {
      format, ...(format === 'jpeg' ? { quality: options.quality ?? 85 } : {}),
      ...(options.clip ? { clip: { x: options.clip.x, y: options.clip.y, width: options.clip.width, height: options.clip.height, scale: 1 } } : {}),
    })
    return Buffer.from(String(r.data ?? ''), 'base64')
  }

  /** The viewport in CSS pixels and the device pixels per CSS pixel. */
  async viewport(): Promise<{ width: number; height: number; scale: number }> {
    const v = await this.evaluate<[number, number, number]>('[innerWidth, innerHeight, devicePixelRatio]')
    return this.lastView = { width: Number(v?.[0] ?? 0), height: Number(v?.[1] ?? 0), scale: Number(v?.[2] ?? 1) || 1 }
  }

  /** What viewport() last answered, for when the page cannot be asked: while it waits on a dialog. */
  get lastViewport(): { width: number; height: number; scale: number } | undefined { return this.lastView }

  async pageInfo(): Promise<{ title: string; url: string }> {
    const v = await this.evaluate<[string, string]>('[document.title, location.href]')
    return { title: String(v?.[0] ?? ''), url: String(v?.[1] ?? '') }
  }

  /** The viewport and how it is shown: what it takes to find the page inside a real window (CapabilityRegistry.pageFrame). */
  async layout(): Promise<PageLayout> {
    const [metrics, page] = await Promise.all([
      this.send('Page.getLayoutMetrics'),
      this.evaluate<[number, number, string, string]>('[innerWidth, innerHeight, document.visibilityState, document.title]'),
    ])
    const view = metrics?.cssVisualViewport ?? {}
    return {
      width: Number(page?.[0] ?? 0), height: Number(page?.[1] ?? 0), zoom: Number(view.zoom ?? 1) || 1, scale: Number(view.scale ?? 1) || 1,
      visible: page?.[2] === 'visible', title: String(page?.[3] ?? ''),
    }
  }

  /**
   * The element a query names, or a bare point. Undefined when the page has no such element. With `look`, for a
   * click: what the page has at the point comes with it (`under`), asked before anything is pressed there. With
   * `field`, for a click that takes the keyboard to a field: an element that is not one for text says so
   * (`notField`), and is the answer whatever point the query has to fall back on.
   */
  async locate(query: CdpQuery, options: { look?: boolean; field?: boolean } = {}): Promise<CdpLocated | undefined> {
    if (query.selector || query.text || query.name) {
      const found = await this.evaluate<CdpLocated | null>(`${LOCATE}(${JSON.stringify({ selector: query.selector, text: query.text, name: query.name, role: query.role, ...(options.look ? { look: true } : {}), ...(options.field ? { field: true } : {}) })})`)
      if (found) return found
      if (!query.point) return undefined
    }
    if (!query.point) return undefined
    return { x: query.point.x, y: query.point.y, frame: { x: query.point.x, y: query.point.y, width: 0, height: 0 }, ...(options.look ? { under: await this.under(query.point) } : {}) }
  }

  /**
   * What the page has at a point of its viewport, in CSS pixels, for a click that names no element (LOOK). A read:
   * nothing is sent to the page's input. A page that answers with anything but the look is taken to have said
   * nothing of the point.
   */
  async under(point: Point): Promise<PageUnder> {
    const seen = await this.evaluate<PageUnder | null>(`${LOOK}(${SECRET_FIELD})(${Number(point.x)}, ${Number(point.y)}, null)`)
    return seen !== null && typeof seen === 'object' && !Array.isArray(seen) ? seen : {}
  }

  /**
   * The page's interactive elements as text, one per line, within a byte budget that is the accessibility read's:
   * 8192 by default, 512 to 65536. `query`, `role` and `exactName` narrow it, and they are applied to the whole page
   * before the cut. When elements are left out the text ends with a line that says how many, and `truncated` is true.
   * When names are cut, a line before that one says how many, in the words of an AX read.
   */
  async outline(options: PageOutlineOptions = {}): Promise<PageOutline> {
    const budget = Math.min(64 * 1024, Math.max(512, Number.isFinite(options.maxBytes) ? Math.floor(options.maxBytes!) : 8192))
    const filters = { ...(options.query ? { query: options.query } : {}), ...(options.role ? { role: options.role } : {}), ...(options.exactName !== undefined ? { exactName: options.exactName } : {}) }
    const read = await this.evaluate<{ lines: string[]; total: number; cuts?: number[] } | string>(`${OUTLINE}(${JSON.stringify({ ...filters, maxBytes: budget })})`)
    // A page that answers with the text itself, as an embedder's own may: taken whole, and searched here as the page
    // script searches, in what a line says before its place and size.
    if (typeof read === 'string' || !read) {
      const query = options.query ? foldPunctuation(options.query).toLowerCase() : ''
      const all = String(read ?? '').split('\n').filter(line => !query || foldPunctuation(line.replace(PLACE_AND_SIZE, '')).toLowerCase().includes(query))
      const shown = all.filter(line => line.trim()).length
      return { text: all.join('\n'), shown, total: shown, truncated: false }
    }
    // How many of the first `shown` lines have a cut name: none of a row that was removed to fit the closing lines.
    const cutIn = (shown: number): number => read.cuts?.filter(i => i < shown).length ?? 0
    const notice = (left: number): string => `… ${left} more element${left === 1 ? '' : 's'} not listed; use query, role or exactName, or raise maxBytes`
    // What a reader of the text alone is told after the lines: how many names are cut, then how many elements are left out.
    const text = (kept: string[], cutNote = true): string => {
      const cut = cutNote ? cutIn(kept.length) : 0, left = read.total - kept.length
      return [...kept, ...(cut ? [`… ${cut} text${cut === 1 ? '' : 's'} cut short`] : []), ...(left ? [notice(left)] : [])].join('\n')
    }
    let lines = read.lines
    const whole = read.total <= lines.length
    while (!whole && lines.length && Buffer.byteLength(text(lines)) > budget) lines = lines.slice(0, -1)
    const clipped = cutIn(lines.length)
    // A cut read makes room for both closing lines. A whole one drops no element for a note: it goes without where
    // the listing fills its bytes, and `clipped` has the count either way.
    const noted = text(lines)
    return {
      text: whole && Buffer.byteLength(noted) > budget ? text(lines, false) : noted,
      shown: lines.length, total: read.total, ...(clipped ? { clipped } : {}), truncated: !whole,
    }
  }

  textState(text: string, containerSelector?: string): Promise<{ present: boolean; visible: boolean; scrollTop: number; scrollLeft: number; x: number; y: number }> {
    return this.evaluate(`${TEXT_STATE}(${JSON.stringify(text)}, ${JSON.stringify(containerSelector ?? null)})`)
  }

  /** A verification wall on the page, if it is one. */
  async blocker(): Promise<BlockerInfo | undefined> {
    const v = await this.evaluate<[string, string]>('[document.title, (document.body && document.body.innerText || "").slice(0, 4000)]')
    return blockerFromPageText(String(v?.[0] ?? ''), String(v?.[1] ?? ''), this.surface)
  }

  // Actuation

  /**
   * `run` writes the input of one act. This says how far the act got when something ends it early.
   *
   * Input ends where a dialog opens: the page takes nothing more until the dialog is answered, and the rest of the
   * act would wait on it for good. An act that had written all of its input (`whole`) went out, and returns: its
   * caller reads `dialog` to see what the page waits on. One that had written part of it is refused with what went
   * out (`sent`), and is not one to send again. One that had written none did not happen, and is refused as any
   * call is while a dialog is open. Which input raised the dialog, if any did, is not known and not said.
   *
   * A stop ends an act before its next press (untilStopped). It stays the stop it is, with what went out before it.
   */
  private async untilEnded(run: () => Promise<unknown>, whole: () => boolean, sent: () => PageSent | undefined): Promise<void> {
    try { await run() } catch (error) {
      if (!(error instanceof ScreenRefusal)) throw error
      const out = sent()
      if (stopped.has(error)) throw out ? sentPartWay(error, out) : error
      if (error.code !== 'dialog_open') throw error
      if (whole()) return
      throw out ? sentPartWay(dialogOpen(error.detail?.dialog as PageDialog), out) : error
    }
  }

  /** One piece of input, counted by `note` once it is written: the page answered it, or a dialog opened while it waited. */
  private async written(call: Promise<unknown>, note: () => void): Promise<void> {
    try { await call } catch (error) { if (raisedDialog(error)) note(); throw error }
    note()
  }

  /** Input that is one call: once written it went out whole, whether the page answered it or a dialog opened first. */
  private async input(run: () => Promise<unknown>): Promise<void> {
    try { await run() } catch (error) { if (!raisedDialog(error)) throw error }
  }

  mouse(type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel', x: number, y: number, extra: Record<string, unknown> = {}): Promise<unknown> {
    return this.send('Input.dispatchMouseEvent', { type, x, y, ...extra })
  }

  /**
   * `modifiers` are DevTools flags for keys held through the click (modifierFlags): a shift-click, a command-click.
   * Resolves with how many times the button went down and came up. The pointer's move there presses nothing: a
   * dialog that opens before the button goes down leaves the click unsent. A click of several that a dialog or a
   * stop ends after its first is refused with those counts.
   */
  async click(x: number, y: number, options: { button?: MouseButton; count?: number; modifiers?: number } = {}): Promise<PageSent> {
    const button = options.button ?? 'left', buttons = button === 'left' ? 1 : 2, count = options.count ?? 1
    const held = options.modifiers ? { modifiers: options.modifiers } : {}
    const sent = { pressesSent: 0, releasesSent: 0 }
    await this.untilEnded(async () => {
      await this.mouse('mouseMoved', x, y, { buttons: 0, ...held })
      for (let n = 1; n <= count; n++) {
        await this.written(this.mouse('mousePressed', x, y, { button, buttons, clickCount: n, ...held }), () => { sent.pressesSent += 1 })
        await this.written(this.mouse('mouseReleased', x, y, { button, buttons: 0, clickCount: n, ...held }), () => { sent.releasesSent += 1 })
      }
    }, () => sent.releasesSent === count, () => sent.pressesSent ? sent : undefined)
    return sent
  }

  /**
   * Press at `from`, move through `steps` points, release at `to`. Works in the background, sliders included.
   * Resolves with the press and the release. A stop that comes while the button is down lets it go where the
   * pointer last was, which is a shorter drag than was asked for: the refusal says that the button went down and
   * came up, and it is the stop also when the page opens a dialog as the button comes up. A dialog that opens while
   * the button is down leaves it down: the page takes no release until it is answered.
   */
  async drag(from: Point, to: Point, options: { steps?: number; holdMs?: number; modifiers?: number } = {}): Promise<PageSent> {
    const steps = Math.max(2, options.steps ?? 12)
    const held = options.modifiers ? { modifiers: options.modifiers } : {}
    const sent = { pressesSent: 0, releasesSent: 0 }
    await this.untilEnded(async () => {
      await this.mouse('mouseMoved', from.x, from.y, { buttons: 0, ...held })
      await this.written(this.mouse('mousePressed', from.x, from.y, { button: 'left', buttons: 1, clickCount: 1, ...held }), () => { sent.pressesSent = 1 })
      let last = from
      try {
        for (let i = 1; i <= steps; i++) {
          const next = { x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps }
          await this.mouse('mouseMoved', next.x, next.y, { button: 'left', buttons: 1, ...held })
          last = next
        }
      } catch (error) {
        if (error instanceof ScreenRefusal && stopped.has(error)) {
          await this.input(() => this.written(this.mouse('mouseReleased', last.x, last.y, { button: 'left', buttons: 0, clickCount: 1, ...held }), () => { sent.releasesSent = 1 }))
        }
        throw error
      }
      if (options.holdMs) await new Promise(r => setTimeout(r, options.holdMs))
      await this.written(this.mouse('mouseReleased', to.x, to.y, { button: 'left', buttons: 0, clickCount: 1, ...held }), () => { sent.releasesSent = 1 })
    }, () => sent.releasesSent === 1, () => sent.pressesSent ? sent : undefined)
    return sent
  }

  /** Positive deltaY scrolls the content up, showing what is further down. */
  wheel(x: number, y: number, deltaX: number, deltaY: number, modifiers = 0): Promise<void> { return this.input(() => this.mouse('mouseWheel', x, y, { deltaX, deltaY, ...(modifiers ? { modifiers } : {}) })) }

  insertText(text: string): Promise<void> { return this.input(() => this.send('Input.insertText', { text })) }

  /**
   * The events of one key press, in order: its modifiers down, the key down and up, its modifiers up. A key that
   * went down comes up. When an event fails, the key-ups still owed are written without waiting for the page to
   * answer them: a page that is busy answers nothing until it is done, and takes the key-ups in their turn when it
   * is. (A page that shows a dialog takes no input at all: the browser drops key-ups written while it shows, as it
   * does when a hand lets go of the keys with the dialog up.) `count` is what the press adds to the tally in `d`
   * once its key has gone out, and `went` is told then. A dialog that ends the press is thrown as it came, once
   * the tally is right: whoever sent the press knows how much of its act that was (untilEnded).
   */
  private async press(events: readonly { type: string; key: string; code?: string }[], d: Delivery, count = 1, went?: () => void): Promise<void> {
    const downs = events.filter(e => e.type !== 'keyUp').length
    let written = 0
    const wrote = (): void => { d.left = true; written += 1; if (written === downs) { d.sent += count; went?.() } }
    try {
      for (const event of events) { await this.send('Input.dispatchKeyEvent', { ...event }); wrote() }
    } catch (error) {
      // An event that timed out is with the browser and takes its turn. One that failed any other way may be lost
      // with its connection: a key-down counts as sent, so the key is let go, and a key-up is written again.
      const again = events[written]!.type === 'keyUp' && !(error instanceof ScreenRefusal && error.code === 'timeout')
      if (mayHaveArrived(error) && !again) wrote()
      const down = events.slice(0, written).filter(e => e.type !== 'keyUp')
      const owed = events.slice(written).filter(e => e.type === 'keyUp' && down.some(k => k.key === e.key && k.code === e.code))
      try { for (const up of owed) await this.send('Input.dispatchKeyEvent', { ...up }, false) } catch { /* the page is gone, and its keys with it */ }
      if (error instanceof ScreenRefusal && error.code === 'dialog_open') throw error
      throw partWay(error, d, 'Input.dispatchKeyEvent')
    }
  }

  /** One key event pair exactly as given. `keys()` and `type()` are the ones that know what a keyboard sends. */
  async key(key: string, options: { code?: string; keyCode?: number; modifiers?: number; text?: string } = {}): Promise<void> {
    const d: Delivery = { left: false, sent: 0 }
    await this.untilEnded(() => this.press(keyPair(key, options), d), () => d.sent > 0, () => undefined)
  }

  /**
   * Key combinations in the native route's grammar ("cmd+a", "shift+right,return"), as the events a keyboard sends.
   * The whole sequence is parsed first: a name it does not know is refused before any key is sent. One that fails
   * later, or that a dialog ends before its last combination, says how many combinations went out (`combosSent`:
   * those whose key went down) and is not retryable. Resolves with that count.
   */
  async keys(sequence: string | readonly string[]): Promise<PageSent> {
    const d: Delivery = { left: false, sent: 0, counts: 'combosSent' }
    const combos = parseKeys(sequence)
    await this.untilEnded(async () => { for (const combo of combos) await this.press(keyEvents(combo), d) },
      () => d.sent === combos.length, () => d.left ? { combosSent: d.sent } : undefined)
    return { combosSent: d.sent }
  }

  /**
   * Typed text as a keyboard gives it: a key press for each character it has a key for, Return and Tab as their keys,
   * and anything else inserted whole. `confirm` presses Return after the text. Text that fails part-way, or that a
   * dialog ends before its last character or its Return, says how many characters went out (`typedChars`, a line
   * break of either kind as one) and is not retryable. Resolves with that count, and with `confirmed` once the
   * Return has gone out. Text past the native route's limit is refused before any of it is sent (typedTextLimit).
   */
  async type(text: string, options: { confirm?: boolean } = {}): Promise<PageSent> {
    typedTextLimit(text)
    const d: Delivery = { left: false, sent: 0, counts: 'typedChars' }
    const steps = typingSteps(text)
    const all = steps.reduce((n, step) => n + ('events' in step ? 1 : Array.from(step.insert).length), 0)
    let confirmed = false
    const sent = (): PageSent => ({ typedChars: d.sent, ...(confirmed ? { confirmed: 'return' as const } : {}) })
    await this.untilEnded(async () => {
      for (const step of steps) {
        if ('events' in step) { await this.press(step.events, d); continue }
        const wrote = (): void => { d.left = true; d.sent += Array.from(step.insert).length }
        try { await this.send('Input.insertText', { text: step.insert }) } catch (error) {
          if (mayHaveArrived(error)) wrote()
          throw error instanceof ScreenRefusal && error.code === 'dialog_open' ? error : partWay(error, d, 'Input.insertText')
        }
        wrote()
      }
      if (options.confirm) await this.press(CONFIRM, d, 0, () => { confirmed = true })
    }, () => d.sent === all && (!options.confirm || confirmed), () => d.left ? sent() : undefined)
    return sent()
  }

  /**
   * Answers the dialog the page is waiting on: accept is its OK, dismiss its Cancel (for the question asked before
   * leaving a page: leave, or stay). `text` is what a prompt returns when accepted; without it the prompt returns
   * what it held, as when a person presses OK. Resolves with the dialog once the page has gone on from it, and
   * `dialog` then says whether the page opened another.
   *
   * `checked` is the dialog the answer was decided for: the one its caller read as open (`dialog`), or null where
   * it read none. Whatever the caller waited for since, the answer is written only while that is still the dialog
   * the page shows, and one that has taken its place is not answered (dialogChanged). Without `checked` the answer
   * is for the dialog that is open now. Either way a dialog gets one answer at a time: while an answer to it is out
   * and has not come back, a second one is refused with nothing written, because it would land on whatever the page
   * shows once the first has landed.
   */
  async answerDialog(accept: boolean, text?: string, checked?: PageDialog | null): Promise<PageDialog> {
    await this.connect()
    const dialog = this.openDialog
    // Compared after everything this answer waited for: from here to the write no reply and no event of the page
    // is read.
    if (checked !== undefined && dialog !== (checked ?? undefined)) throw dialogChanged(checked, dialog)
    if (dialog && (this.answerGoing === dialog || (this.answerOut === dialog && [...this.pending.values()].some(p => p.input?.answer)))) {
      throw new ScreenRefusal('bad_request', 'an answer to this dialog is already on its way to the page from another call and has not come back: a second one would go to whatever the page shows once the first has landed. Nothing was answered by this one. Read what the page shows (windows lists a dialog) once that call has ended, then answer that', { retryable: false, detail: { reason: 'dialog_changed' } })
    }
    if (!dialog) throw new ScreenRefusal('bad_request', 'this page is not showing a JavaScript dialog that this connection saw open. A dialog can be answered only over the connection that was attached when it opened: one that was open before this connection is answered in the browser window, or cleared by reloading the page (cdp Page.reload). A single command ends with its connection, and dismisses the dialog it leaves open where it may: to accept one, act and answer in one batch', { retryable: false, detail: { reason: 'no_dialog' } })
    const closed = new Promise<void>(resolve => { this.dialogClosed.push(resolve) })
    const promptText = dialog.type === 'prompt' && accept ? text ?? this.promptDefault ?? dialog.defaultPrompt : undefined
    this.answerGoing = dialog
    this.goingOn = true
    try {
      // Counted apart from the act it is part of: the browser may answer that it had no dialog, and that answer is
      // the proof that this one went into nothing. Every other end of it counts as input, as it does when written.
      let written = false
      try {
        await countingApart(async said => {
          try { await this.send('Page.handleJavaScriptDialog', { accept, ...(promptText !== undefined ? { promptText } : {}) }) } finally { written = said() }
        })
      } catch (error) {
        // The browser had no dialog for it (receive): this answer answered nothing, and the page is not held by one.
        if (error instanceof ScreenRefusal && error.code === 'bad_request' && this.openDialog !== dialog) {
          throw new ScreenRefusal('bad_request', 'the dialog is no longer open: it was answered before this answer arrived, by an earlier answer whose reply was lost or by a person in the browser window. Nothing was answered now, and the page is not held by it. Read the page', { retryable: false, detail: { reason: 'no_dialog', dialog } })
        }
        if (written) noteSent()
        throw error
      }
      noteSent()
      await Promise.race([closed, pause(1_000)])
      if (this.openDialog === dialog) this.openDialog = undefined
      // The page goes on from where it stopped. It answers again once it has, or opens its next dialog first.
      if (!this.openDialog) await Promise.race([this.send('Runtime.evaluate', { expression: '0' }).catch(() => undefined), pause(1_000)])
    } finally {
      this.goingOn = false
      if (this.answerGoing === dialog) this.answerGoing = undefined
    }
    return dialog
  }

  /**
   * Focuses an element by a click and selects what it holds, so inserted text replaces it. False when there is no
   * such element. The click is looked at first, as every click on a page is (LOOK): one that would land on
   * something else, on a password field that is not the element named, or outside the part of the page that shows
   * is refused with nothing sent (clickRefusal), so that text meant for the element is not typed into whatever
   * took its click. True once the click has gone out whole and the element has the keyboard (focusAt). Where it
   * does not have it after the click, nothing is selected and the refusal says so (keyboardElsewhere): text that
   * followed would go to whatever has the keyboard.
   *
   * The element has to be one for text (LOCATE with `field`). Words that are on something else find no field:
   * false, with nothing pressed. A selector that names a control of another kind is refused with nothing pressed
   * (controlRefusal). And where the click left the keyboard on such a control, nothing is selected and the refusal
   * says that the click went out (keyboardOnControl).
   */
  async focus(query: CdpQuery): Promise<boolean> {
    const at = await this.locate(query, { look: true, field: true })
    if (!at) return false
    if (at.notField) { if (query.selector) throw controlRefusal(at.notField); return false }
    const elsewhere = clickRefusal(at.under)
    if (elsewhere) throw elsewhere
    const took = await this.focusAt(at, query)
    if (took === false) throw keyboardElsewhere(at.under?.name)
    if (took !== true) throw keyboardOnControl(took.other, at.under?.name)
    return true
  }

  /**
   * The click and the selection of focus(), at a point whose look its caller has read: the keyboard goes to what
   * is there, and what that holds is selected, so inserted text replaces it. `query` is the search that found the
   * element the click is meant for, and nothing for a click at a bare point.
   *
   * Resolves once the click has gone out whole, one press and one release, with whether the field has the keyboard
   * after it (TOOK). False: it does not, nothing was selected, and text that followed would go to whatever has the
   * keyboard, so none is to follow. `{ other }`: a control of another kind has it, named in a word, which takes
   * no text: none is to follow either, and no Return. A page that answers with anything but one of those two is
   * taken to have said nothing against it. A page that shows a dialog by then takes no selection and is asked
   * nothing, and whoever asked hears of the dialog with the next thing it sends.
   */
  async focusAt(point: Point, query: CdpQuery = {}): Promise<boolean | { other: string }> {
    await this.click(point.x, point.y)
    if (this.openDialog) return true
    const found = query.selector || query.text || query.name ? { selector: query.selector, text: query.text, name: query.name, role: query.role } : null
    try {
      const took = await this.evaluate<unknown>(`${TOOK}(${JSON.stringify(found)}, ${Number(point.x)}, ${Number(point.y)})`)
      if (took === false) return false
      const other = took !== null && typeof took === 'object' ? (took as { other?: unknown }).other : undefined
      return typeof other === 'string' && other ? { other } : true
    } catch (error) { if (!(error instanceof ScreenRefusal) || error.code !== 'dialog_open') throw error }
    return true
  }
}

/** A page as a VlaSurface: screenshots out, mouse events in. Frame pixels are CSS pixels when the scale is 1. */
export class CdpVlaSurface implements VlaSurface {
  readonly width: number
  readonly height: number
  private state: MouseState
  private cdp: CdpBackend
  private scale: number
  private drawCursor: boolean
  private quality: number
  private captureRect?: CaptureRect
  private cropContextId?: number

  constructor(cdp: CdpBackend, view: { width: number; height: number; scale?: number }, options: { drawCursor?: boolean; quality?: number } = {}) {
    this.cdp = cdp
    this.scale = view.scale ?? 1
    this.width = Math.round(view.width * this.scale); this.height = Math.round(view.height * this.scale)
    this.drawCursor = options.drawCursor ?? true
    this.quality = options.quality ?? 85
    this.state = { x: this.width / 2, y: this.height / 2, left: false, right: false }
  }

  static async open(cdp: CdpBackend, options: { drawCursor?: boolean; quality?: number } = {}): Promise<CdpVlaSurface> {
    return new CdpVlaSurface(cdp, await cdp.viewport(), options)
  }

  get mouse(): Readonly<MouseState> { return this.state }

  setCaptureRect(rect: CaptureRect | undefined): void { this.captureRect = rect ? { x: rect.x, y: rect.y, w: rect.w, h: rect.h } : undefined }

  async captureJpeg(): Promise<Uint8Array> {
    // A run that a stop ended does not go on watching the page for a step it will not take.
    refuseAfterStop()
    // The model was trained on frames that show the pointer, and a headless page draws none. It is drawn at its place
    // in the whole page, so cropping the unclipped frame puts it at that place less the crop origin.
    if (this.drawCursor) await this.cdp.evaluate(`${CURSOR}(${this.state.x / this.scale}, ${this.state.y / this.scale})`)
    const c = this.captureRect
    const needsCrop = c !== undefined && (c.x !== 0 || c.y !== 0 || c.w !== this.width || c.h !== this.height)
    if (!needsCrop) return this.cdp.screenshot({ format: 'jpeg', quality: this.quality })
    // Never pass `clip` to Page.captureScreenshot: Chromium mutates device emulation and RenderWidgetHostView size
    // during clipped captures, visibly shifting headed windows and flashing a blank band at the bottom on every frame.
    // Capture the full viewport unclipped and crop offscreen in an isolated world instead.
    const full = await this.cdp.screenshot({ format: 'jpeg', quality: Math.max(this.quality, 95) })
    return this.cropJpeg(full, c)
  }

  private async cropContext(): Promise<number | undefined> {
    if (this.cropContextId !== undefined) return this.cropContextId
    try {
      const tree = await this.cdp.send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree')
      const frameId = tree?.frameTree?.frame?.id
      if (!frameId) return undefined
      const world = await this.cdp.send<{ executionContextId?: number }>('Page.createIsolatedWorld', {
        frameId,
        worldName: 'clara_screen_crop',
      })
      if (typeof world?.executionContextId === 'number') {
        this.cropContextId = world.executionContextId
        return this.cropContextId
      }
    } catch {
      // Fall back to the main world if isolated worlds are unavailable on this target.
    }
    return undefined
  }

  private async cropJpeg(jpeg: Uint8Array, rect: CaptureRect): Promise<Uint8Array> {
    const x = Math.round(rect.x), y = Math.round(rect.y)
    const w = Math.max(1, Math.round(rect.w)), h = Math.max(1, Math.round(rect.h))
    const quality = clamp(this.quality, 1, 100) / 100
    const expression = `${CROP_JPEG}(${JSON.stringify(Buffer.from(jpeg).toString('base64'))}, ${x}, ${y}, ${w}, ${h}, ${quality})`
    const run = async (contextId?: number): Promise<string> => {
      const r = await this.cdp.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true, ...(contextId !== undefined ? { contextId } : {}) },
      )
      if (r.exceptionDetails) {
        throw new ScreenRefusal('bad_request', `the page threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'exception'}`)
      }
      if (typeof r.result?.value !== 'string') {
        throw new ScreenRefusal('unavailable', 'cropping the CDP screenshot did not return JPEG bytes', { retryable: true })
      }
      return r.result.value
    }
    const contextId = await this.cropContext()
    let cropped: string
    try {
      cropped = await run(contextId)
    } catch (error) {
      // A page navigation destroys the isolated world context; recreate it once and retry.
      if (contextId === undefined || !(error instanceof ScreenRefusal && error.code === 'bad_request' && error.detail?.cdp)) throw error
      this.cropContextId = undefined
      const fresh = await this.cropContext()
      cropped = await run(fresh)
    }
    return Buffer.from(cropped, 'base64')
  }

  async applyMouse(x: number, y: number, left: boolean, right: boolean, scrollTicks: number): Promise<ReadonlySet<MouseButton>> {
    const s = this.state, released = new Set<MouseButton>()
    const releasing = (s.left || s.right) && !left && !right && !scrollTicks
    if (!releasing) refuseAfterStop()
    const nextX = clamp(x, 0, this.width - 1), nextY = clamp(y, 0, this.height - 1)
    try {
      await this.cdp.mouse('mouseMoved', nextX / this.scale, nextY / this.scale, { buttons: (s.left ? 1 : 0) | (s.right ? 2 : 0) })
      s.x = nextX
      s.y = nextY
    } catch (error) {
      // A stop can refuse the move just before the write. Still lift the button where the page last saw it.
      if (!releasing || !(error instanceof ScreenRefusal && stopped.has(error))) throw error
    }
    const cx = s.x / this.scale, cy = s.y / this.scale
    const press = async (button: 'left' | 'right') => {
      // A lost reply may still require cleanup. A stop before the write cannot have pressed the button.
      s[button] = true
      try {
        await this.cdp.mouse('mousePressed', cx, cy, { button, buttons: button === 'left' ? 1 : 2, clickCount: 1 })
      } catch (error) {
        if (error instanceof ScreenRefusal && stopped.has(error)) s[button] = false
        throw error
      }
    }
    if (left && !s.left) await press('left')
    else if (!left && s.left) { s.left = false; await this.cdp.mouse('mouseReleased', cx, cy, { button: 'left', buttons: 0, clickCount: 1 }); released.add('left') }
    if (right && !s.right) await press('right')
    else if (!right && s.right) { s.right = false; await this.cdp.mouse('mouseReleased', cx, cy, { button: 'right', buttons: 0, clickCount: 1 }); released.add('right') }
    if (scrollTicks !== 0) await this.cdp.wheel(cx, cy, 0, -scrollTicks * 40)
    return released
  }

  /** Takes the drawn pointer out of the page, so later screenshots and reads do not show it. */
  async close(): Promise<void> {
    this.cropContextId = undefined
    if (!this.drawCursor) return
    try { await this.cdp.evaluate(`document.getElementById('__clara_screen_cursor')?.remove()`) } catch { /* the page is gone */ }
  }
}
