import assert from 'node:assert/strict'
import { test } from 'node:test'
import { refusalFromHelper } from '../src/capabilities/index.ts'
import { attemptWithoutDialogWords, dialogWithout, refusalWithoutDialogWords, refusalWithoutTreeText, refusedWithoutDialogWords, withoutTreeText } from '../src/router/act-text.ts'
import { ScreenRefusal } from '../src/types.ts'

const WORD = 'policy_denied'
/** What a refusal is said as once its own sentence is withheld: its code, its reason where it gives one, and why the rest is not there. */
const withheld = (codeAndReason: string, word = WORD) =>
  `${codeAndReason}. What else this refusal says is withheld, since it can name what is in the window: this caller is not given the text of the window's accessibility tree (${word}).`
/** Text that is on a screen in these tests and nowhere in what a caller may keep. */
const ON_SCREEN = /Harbour|Upper deck|Main deck|Edit > Paste|File > Save|fares for March|"Name"|popUpButton|sheet/

test('an answer for a caller that is not given the tree keeps what names nothing and loses what the helper said of an element', () => {
  // Every field the helper's reply fills in an act's answer, as HelperClient.act names them, and the reply beside them.
  const answer = {
    sent: true, restoration: 'restored', clipboardChanged: true, already: true, checked: true, expanded: false, selected: true, visible: true,
    reason: 'no_text_focus', methodUsed: 'ax_menu', generation: 7, tookFocus: false, targetAlreadyFront: true, effect: 'changed', focusRestored: false,
    focusNote: 'the app came forward after its act\'s time, so it was left in front', focusClick: true, focusConfirmed: false, caretAtEnd: true,
    chromeOpened: [92], chromeClosed: [93], blockedBy: { window: 12, title: 'Notes', app: 'Notes', bundle: 'com.example.notes' },
    acted: { role: 'button', label: 'Save the draft to Harbour Office', labelLeft: 40 }, openDialog: { ref: 'e9', role: 'sheet', label: 'Harbour Office wants to download' },
    tried: [{ method: 'ax', result: 'no_change', delivered: true }, { method: 'ax_focus_key', result: 'not_in_front' }],
    stillClosed: true, basis: ['state', 'label'], choice: { chosen: 'Upper deck', valueAfter: 'Upper deck', verified: true, delivery: 'ax_press' },
    raised: true, windowTitle: 'Inbox', columnHeader: true, sortDirection: 'ascending', confirmed: 'return', titleAtConfirm: 'Inbox',
    fallback: 'paste', menuItem: 'Edit > Paste', menuItems: ['Edit > Paste', null], matchedMenu: 'File > Save', picked: 'button "Save the draft to Harbour Office"',
    repaired: true, pasteWithheld: true, timing: { checks: 1, glide: 0, baselines: 2, input: 3, settle: 4, evidence: 5, total: 15, call: 18 },
    // And what the session adds to it.
    hint: 'a bare point is a window point', dialog: { type: 'alert', message: 'Saved' }, pressesSent: 1, releasesSent: 1, typedChars: 4, combosSent: 2,
    answered: { type: 'confirm', message: 'Leave?', accepted: true }, unlooked: 'cross_origin_frame', offscreen: true, scrolledIntoView: false, incidentalChange: true,
    verification: { outcome: 'verified', checks: { exists: 'verified' }, matches: 1, ref: 'e3', reads: 1, waitedMs: 0 }, focused: true, ok: true,
    afterShot: { shot: 'shot_1', path: '/tmp/after.jpg', size: { width: 1600, height: 1200 }, scale: 2 }, lateFocus: { window: 12, app: 'Notes' },
    raw: {
      id: 4, ok: true, method_used: 'ax_menu', effect: 'changed', acted: { role: 'button', label: 'Save the draft to Harbour Office' }, matched_menu: 'File > Save',
      menu_item: 'Edit > Paste', picked: 'button "Save the draft to Harbour Office"', chosen: 'Upper deck', value_after: 'Upper deck', verified: true, delivery: 'ax_press',
      window_title: 'Inbox', focus_note: 'the app came forward', basis: ['state', 'label'], blocked_by: { window: 12, title: 'Notes' }, a_key_from_later: 'Subject: fares for March',
      // Keys that are the session's to write on an answer, and a window's on a refusal. In the reply they are the helper's, and are not known.
      hint: 'press "Harbour Office" again', title: 'Harbour Office', dialog: { type: 'alert', message: 'Harbour Office is closed' },
    },
  }
  const held = withoutTreeText(answer, WORD)
  // What goes is the element's role and label, the option, the menu items and the line of what was pressed, in the
  // named fields and in the reply alike, and a key of the reply that nothing here knows the helper to say of the window.
  const { acted: _acted, choice: _choice, menuItem: _item, menuItems: _items, matchedMenu: _menu, picked: _picked, raw: _raw, dialog: _dialog, answered: _answered, ...stays } = answer
  assert.deepEqual(held, {
    ...stays,
    // That a dialog is open over the window stays, with the ref to read it by. What it says goes.
    openDialog: { ref: 'e9' },
    // The dialog the page shows, and the one the act answered, are told by their kind, with the caller's own answer.
    dialog: { type: 'alert', axWithheld: WORD }, answered: { type: 'confirm', accepted: true, axWithheld: WORD },
    raw: { id: 4, ok: true, method_used: 'ax_menu', effect: 'changed', verified: true, delivery: 'ax_press', window_title: 'Inbox', focus_note: 'the app came forward', basis: ['state', 'label'], blocked_by: { window: 12, title: 'Notes' } },
    axWithheld: WORD,
  })
  assert.doesNotMatch(JSON.stringify(held), ON_SCREEN)
  // The answer it was made from is as it was.
  assert.deepEqual([answer.acted.label, answer.raw.acted.label, 'axWithheld' in answer], ['Save the draft to Harbour Office', 'Save the draft to Harbour Office', false])

  // A password field is said to be one, and nothing else of it.
  assert.deepEqual(withoutTreeText({ methodUsed: 'ax', acted: { role: 'textField', label: '', secure: true }, raw: { method_used: 'ax', acted: { role: 'textField', label: '', secure: true } } }, WORD),
    { methodUsed: 'ax', acted: { secure: true }, raw: { method_used: 'ax', acted: { secure: true } }, axWithheld: WORD })
  // A key that is kept as it is where it is the answer's own is no way to keep the text of an element by.
  assert.deepEqual(withoutTreeText({ methodUsed: 'ax', acted: { title: 'Harbour Office', app: 'Harbour', hint: 'Harbour', secure: true }, raw: {} }, WORD), { methodUsed: 'ax', acted: { secure: true }, raw: {}, axWithheld: WORD })
  // A word under a key for this tool's words stays where it is a word, and a list with an entry gone goes whole.
  assert.deepEqual(withoutTreeText({ methodUsed: 'ax', reason: 'Harbour Office is closed', basis: ['state', 'Harbour Office'], fallback: 'File > Save', chromeOpened: [1, 2], raw: {} }, WORD),
    { methodUsed: 'ax', chromeOpened: [1, 2], raw: {}, axWithheld: WORD })
  // The method is one of those words too. Text that is none is not passed on as the method.
  assert.deepEqual(withoutTreeText({ methodUsed: 'Harbour Office', raw: {} }, WORD), { methodUsed: 'unknown', raw: {}, axWithheld: WORD })
})

test('an answer that said nothing of an element has nothing withheld, and no word', () => {
  // An act over DevTools: what it wrote to the page.
  const page = { methodUsed: 'cdp', raw: {}, pressesSent: 1, releasesSent: 1, sent: true }
  assert.deepEqual(withoutTreeText(page, WORD), page)
  // A native act whose reply named no element.
  const scroll = { methodUsed: 'event', effect: 'changed', basis: ['pixels'], sent: true, timing: { checks: 0, glide: 0, baselines: 1, input: 1, settle: 2, evidence: 3, total: 7 }, raw: { method_used: 'event', effect: 'changed', basis: ['pixels'] } }
  assert.deepEqual(withoutTreeText(scroll, WORD), scroll)
  assert.equal('axWithheld' in withoutTreeText(scroll, WORD), false)
})

test('a refusal for such a caller keeps its code, its counts and its yes and no, and its sentence only where core wrote it', () => {
  // The helper says what a ref's name was and is now.
  const stale = refusalFromHelper({ error: 'stale_ref', detail: 'e3 changed since it was read: its name was "Save" and is now "Save the draft to Harbour Office"; read it again', retryable: false })
  const held = refusalWithoutTreeText(stale, WORD)
  assert.ok(held instanceof ScreenRefusal && held !== stale)
  assert.deepEqual(held.toJSON(), { code: 'stale_ref', message: withheld('stale_ref'), retryable: false, detail: { helper: true, helperCode: 'stale_ref', axWithheld: WORD } })

  // A refused click with everything a helper's refusal can carry: what covers the target keeps its ref, the field
  // the text went into, the options, the lines of what fits and the value after are gone, and all that says how far
  // the act got is there.
  const covered = refusalFromHelper({
    error: 'needs_foreground', detail: 'the click on e3 would land on sheet "Unsaved changes in Harbour Office", which covers it', retryable: true, reason: 'covered', input_sent: true,
    took_focus: false, focus_click: true, focus_press: true, typed_chars: 3, combos_sent: 1, expected_length: 9, actual_length: 3, typed_length: 3, clipboard_changed: true, restoration: 'restored', fallback: 'paste',
    tried: [{ method: 'ax', result: 'refused' }, { method: 'event', result: 'covered', delivered: false }], cover: { ref: 'e9', role: 'sheet', label: 'Unsaved changes in Harbour Office' },
    landed_in: { role: 'textField', label: 'Name' }, options: ['Upper deck', 'Main deck'], candidates: ['e4 AXMenuItem "Upper deck"'], value_after: 'Main deck', role: 'popUpButton', opened: 'ax_press', closed: false,
    window: 11, matches: 2, positions: [1, 4], read: 6, app: 'Mail', title: 'Inbox', blocked_by: { window: 12, title: 'Notes' }, no_page: { reason: 'page_hidden', retryable: false, occluded_by: [12] },
  })
  assert.match(covered.message, /Harbour Office/)
  const less = refusalWithoutTreeText(covered, 'needs_approval') as ScreenRefusal
  assert.deepEqual(less.toJSON(), {
    code: 'needs_foreground', message: withheld('needs_foreground: covered', 'needs_approval'), retryable: true, sent: true,
    detail: {
      reason: 'covered', helper: true, helperCode: 'needs_foreground', clipboardChanged: true, restoration: 'restored', combosSent: 1, typedChars: 3, expectedLength: 9, actualLength: 3, typedLength: 3,
      focusClick: true, focusPress: true, blockedBy: { window: 12, title: 'Notes' }, noPage: { reason: 'page_hidden', retryable: false, occludedBy: [12] }, window: 11, app: 'Mail', title: 'Inbox', fallback: 'paste',
      tried: [{ method: 'ax', result: 'refused' }, { method: 'event', result: 'covered', delivered: false }], cover: { ref: 'e9' }, matches: 2, positions: [1, 4], read: 6, opened: 'ax_press', closed: false, tookFocus: false,
      axWithheld: 'needs_approval',
    },
  })
  assert.doesNotMatch(JSON.stringify(less), ON_SCREEN)
  // The refusal it was made from is as it was.
  assert.deepEqual([(covered.detail!.cover as { label: string }).label, 'axWithheld' in covered.detail!], ['Unsaved changes in Harbour Office', false])

  // What core wrote from the policy, a lease or the caller's own arguments names nothing on a screen, and stays whole.
  const denied = new ScreenRefusal('policy_denied', 'the default profile (looks) denies observe.ax', { detail: { profile: 'looks', matchedRule: 'profile:looks:observe.ax' } })
  const badPoint = new ScreenRefusal('bad_request', 'a target is {ref}, {point: {x, y}} or {shot, x, y}')
  for (const own of [denied, badPoint]) assert.equal(refusalWithoutTreeText(own, WORD), own)
  // The same code from the helper is the helper's sentence, and a sentence of core's that is not on the list is not known to name nothing.
  const hidden = refusalWithoutTreeText(refusalFromHelper({ error: 'hidden_app', detail: 'Harbour Office is hidden' }), WORD) as ScreenRefusal
  const unlisted = refusalWithoutTreeText(new ScreenRefusal('no_effect', 'The press on "Harbour Office" showed no change.', { retryable: false, sent: true, detail: { reason: 'no_change', effect: 'no_effect', label: 'Harbour Office' } }), WORD) as ScreenRefusal
  assert.deepEqual([hidden.message, hidden.detail], [withheld('hidden_app'), { helper: true, helperCode: 'hidden_app', axWithheld: WORD }])
  assert.deepEqual(unlisted.toJSON(), { code: 'no_effect', message: withheld('no_effect: no_change'), retryable: false, sent: true, detail: { reason: 'no_change', effect: 'no_effect', axWithheld: WORD } })

  // A caller that is given the tree has no word, and gets what was thrown. So does anything that is no refusal.
  const bug = new TypeError('Harbour Office is not a function')
  assert.equal(refusalWithoutTreeText(stale, undefined), stale)
  assert.equal(refusalWithoutTreeText(bug, WORD), bug)
  assert.equal(refusalWithoutTreeText('Harbour Office', WORD), 'Harbour Office')
})

test('the refusal of an act that answered ok: false is held to the rule for a refusal, and the answer says that something went', () => {
  const lost = refusalFromHelper({ error: 'timeout', detail: 'Harbour Office did not answer the press on button "Save"', retryable: false, reason: 'delivery_unknown', typed_chars: 2 })
  const failed = withoutTreeText({ methodUsed: 'unknown', raw: {}, ok: false, error: lost.toJSON() }, WORD)
  assert.deepEqual(failed, {
    methodUsed: 'unknown', raw: {}, ok: false, axWithheld: WORD,
    error: { code: 'timeout', message: withheld('timeout: delivery_unknown'), retryable: false, detail: { reason: 'delivery_unknown', helper: true, helperCode: 'timeout', typedChars: 2, axWithheld: WORD } },
  })
  // One that core wrote stays, with the wall it names, and then nothing was withheld.
  const stopped = { methodUsed: 'unknown', raw: {}, ok: false, error: new ScreenRefusal('stopped', 'Agent A was stopped by the owner', { retryable: false, detail: { reason: 'owner_stop', blocker: { kind: 'lock_screen', message: 'The screen is locked' } } }).toJSON() }
  assert.deepEqual(withoutTreeText(stopped, WORD), stopped)
})

// A JavaScript dialog on a page

/** What a dialog says and what its prompt came filled with, each with a quote mark, a line break and a word of a refusal's own sentence. */
const SAYS = 'Kelp ledger "Q7-481516" answered\nfor the page at pier nine'
const FILLED = 'tide-4 "kelp"\ndismiss 23-skidoo'
const ASKS = { type: 'prompt', message: SAYS, defaultPrompt: FILLED } as const
/** The end of every sentence that is written for a caller that is not given the dialog's words. */
const notGiven = (word = WORD) => `this caller is not given the text of the window's accessibility tree (${word}).`
/** A refusal of a dialog as such a caller gets it: what the code, the reason and the kind stand for, and that the words are withheld. */
const ofDialog = (codeAndReason: string, said: string, word = WORD) => `${codeAndReason}. ${said} What the dialog says is withheld: ${notGiven(word)}`
const SHOWING = 'The page is showing a JavaScript prompt, and nothing else reaches the page until it is answered: act dialog with name accept or dismiss, and text to fill it in.'
const PART_WAY = ' It opened part-way through this call, which is not one to send again whole: detail says what went out before it, and the rest was not sent. Answer the dialog, then check the page before anything is sent again.'
/** Nothing of what the dialog said: no run of twelve characters of either text, as it is or as JSON writes it. */
const noneOfIt = (given: unknown): void => {
  const written = JSON.stringify(given)
  for (const text of [SAYS, FILLED]) {
    for (let at = 0; at + 12 <= text.length; at++) {
      const piece = text.slice(at, at + 12)
      assert.equal(written.includes(JSON.stringify(piece).slice(1, -1)), false, JSON.stringify(piece))
    }
  }
}

test('a dialog is told by its kind to a caller that is not given the page\'s text: the kind, the caller\'s own answer, and the word for why', () => {
  // From the kind and nothing else: a field that a dialog is given later is not passed on.
  assert.deepEqual(dialogWithout({ ...ASKS, url: `https://ferry.example/?said=${SAYS}` } as typeof ASKS, WORD), { type: 'prompt', axWithheld: WORD })
  // In an act's answer: the dialog the page shows after it, and the one it answered.
  const raised = withoutTreeText({ methodUsed: 'cdp', raw: {}, dialog: ASKS, pressesSent: 1, releasesSent: 1, sent: true }, WORD)
  assert.deepEqual(raised, { methodUsed: 'cdp', raw: {}, dialog: { type: 'prompt', axWithheld: WORD }, pressesSent: 1, releasesSent: 1, sent: true, axWithheld: WORD })
  const answered = withoutTreeText({ methodUsed: 'cdp', raw: {}, answered: { ...ASKS, accepted: true }, dialog: { type: 'beforeunload', message: SAYS }, sent: true }, 'needs_approval')
  assert.deepEqual(answered, {
    methodUsed: 'cdp', raw: {}, answered: { type: 'prompt', accepted: true, axWithheld: 'needs_approval' }, dialog: { type: 'beforeunload', axWithheld: 'needs_approval' }, sent: true, axWithheld: 'needs_approval',
  })
  for (const told of [raised, answered]) noneOfIt(told)
  // What is under the key and is no dialog of a kind this tool has is withheld whole, as any other text is.
  for (const other of [{ type: 'sheet', message: SAYS }, { message: SAYS }, SAYS, [ASKS]]) {
    assert.deepEqual(withoutTreeText({ methodUsed: 'cdp', raw: {}, dialog: other, answered: other }, WORD), { methodUsed: 'cdp', raw: {}, axWithheld: WORD })
  }
  // The caller's own answer is a yes or a no: anything else under that key is not passed on.
  assert.deepEqual(withoutTreeText({ methodUsed: 'cdp', raw: {}, answered: { ...ASKS, accepted: SAYS } }, WORD), { methodUsed: 'cdp', raw: {}, answered: { type: 'prompt', axWithheld: WORD }, axWithheld: WORD })
  // The answers they were made from are as they were.
  assert.deepEqual(ASKS, { type: 'prompt', message: SAYS, defaultPrompt: FILLED })
})

test('a refusal that a dialog gave rise to is a sentence written from its code, its reason and the kind, whatever the sentence it was thrown with', () => {
  // Each refusal as two throwers word it: the first as the page words it today, the second with the dialog's words
  // in every place a sentence can have them, the third with none.
  const worded = (said: string) => [said, `${FILLED} ${SAYS} said "${SAYS}", and ${FILLED}.`, '']
  const rebuilt = (code: 'dialog_open' | 'bad_request', sentence: string, detail: Record<string, unknown>, options: { sent?: boolean } = {}) =>
    (refusalWithoutTreeText(new ScreenRefusal(code, sentence, { retryable: false, ...options, detail }), WORD) as ScreenRefusal).toJSON()

  // A call that the dialog kept from the page.
  for (const sentence of worded(`the page is showing a JavaScript prompt: "${SAYS}". Nothing else reaches the page until it is answered: act dialog with name accept or dismiss, and text to fill it in`)) {
    assert.deepEqual(rebuilt('dialog_open', sentence, { reason: 'not_sent', dialog: ASKS }), {
      code: 'dialog_open', message: ofDialog('dialog_open: not_sent', SHOWING), retryable: false, detail: { reason: 'not_sent', dialog: { type: 'prompt', axWithheld: WORD }, axWithheld: WORD },
    })
    // One that a dialog ended part-way, with what went out before it. Whether input went out is what it was.
    assert.deepEqual(rebuilt('dialog_open', sentence, { reason: 'delivery_unknown', dialog: ASKS, raised: true, pressesSent: 1, releasesSent: 0, typedChars: 3, confirmed: 'return', landedIn: SAYS }, { sent: true }), {
      code: 'dialog_open', message: ofDialog('dialog_open: delivery_unknown', SHOWING + PART_WAY), retryable: false, sent: true,
      detail: { reason: 'delivery_unknown', raised: true, pressesSent: 1, releasesSent: 0, typedChars: 3, confirmed: 'return', dialog: { type: 'prompt', axWithheld: WORD }, axWithheld: WORD },
    })
  }
  // An answer for another dialog than the page shows, and one for a dialog that had gone.
  for (const sentence of worded('the page shows a JavaScript prompt, and this answer is for a confirm. Nothing was answered. Read what the page shows (windows lists a dialog), then answer that')) {
    assert.deepEqual(rebuilt('bad_request', sentence, { reason: 'dialog_changed', dialog: ASKS }, { sent: false }), {
      code: 'bad_request', retryable: false, sent: false, detail: { reason: 'dialog_changed', dialog: { type: 'prompt', axWithheld: WORD }, axWithheld: WORD },
      message: ofDialog('bad_request: dialog_changed', 'Nothing was answered: the page shows a JavaScript prompt now, which is not the dialog, or not the kind, that this answer was for. An answer to the one it shows is an act dialog of its own, with name accept or dismiss, and text to fill it in.'),
    })
    assert.deepEqual(rebuilt('bad_request', sentence, { reason: 'no_dialog', dialog: { type: 'beforeunload', message: SAYS } }), {
      code: 'bad_request', retryable: false, detail: { reason: 'no_dialog', dialog: { type: 'beforeunload', axWithheld: WORD }, axWithheld: WORD },
      message: ofDialog('bad_request: no_dialog', 'Nothing was answered now: the dialog this answer was for, a JavaScript beforeunload, was no longer open. It was answered before this answer arrived, by an earlier answer whose reply was lost or by a person in the browser window, and the page is not held by it.'),
    })
  }
  // The question before a page is left names its two answers as the page's own refusal does.
  assert.equal(rebuilt('dialog_open', '', { reason: 'not_sent', dialog: { type: 'beforeunload', message: '' } }).message,
    ofDialog('dialog_open: not_sent', 'The page is showing a JavaScript beforeunload, and nothing else reaches the page until it is answered: act dialog with name accept to leave the page or dismiss to stay on it.'))

  // A refusal with a dialog in its detail that has another code or reason, one of core's own among them, is said
  // as what it is about: its sentence is not known to leave the dialog's words out.
  for (const [code, reason] of [['unavailable', 'page_gone'], ['stopped', 'owner_stop'], ['policy_denied', undefined]] as const) {
    const held = (refusalWithoutTreeText(new ScreenRefusal(code, `while "${SAYS}" was open`, { detail: { ...(reason ? { reason } : {}), dialog: ASKS, was: ASKS, title: 'Ferry booking' } }), WORD) as ScreenRefusal).toJSON()
    assert.deepEqual(held, {
      code, detail: { ...(reason ? { reason } : {}), title: 'Ferry booking', dialog: { type: 'prompt', axWithheld: WORD }, axWithheld: WORD },
      message: `${reason ? `${code}: ${reason}` : code}. This refusal is about a JavaScript prompt on the page. What else it says is withheld, and so is what the dialog says: ${notGiven()}`,
    })
  }
  // The page's own code with no dialog beside it, or with what is no dialog of a kind this tool has: no kind is named, and none is made up.
  for (const detail of [{ reason: 'not_sent' }, { reason: 'not_sent', dialog: { type: 'sheet', message: SAYS } }, { reason: 'not_sent', dialog: SAYS }]) {
    assert.deepEqual(rebuilt('dialog_open', `the page is showing a JavaScript prompt: "${SAYS}"`, detail), {
      code: 'dialog_open', retryable: false, detail: { reason: 'not_sent', axWithheld: WORD },
      message: ofDialog('dialog_open: not_sent', 'The page is showing a JavaScript dialog, and nothing else reaches the page until it is answered: act dialog with name accept or dismiss.'),
    })
  }

  // The same refusal as the error of an act that answered ok: false, and the answer says that something went.
  const failed = withoutTreeText({ methodUsed: 'unknown', raw: {}, ok: false, error: new ScreenRefusal('dialog_open', `"${SAYS}"`, { retryable: false, detail: { reason: 'delivery_unknown', dialog: ASKS, typedChars: 2 } }).toJSON() }, WORD)
  assert.deepEqual(failed, {
    methodUsed: 'unknown', raw: {}, ok: false, axWithheld: WORD,
    error: { code: 'dialog_open', message: ofDialog('dialog_open: delivery_unknown', SHOWING + PART_WAY), retryable: false, detail: { reason: 'delivery_unknown', typedChars: 2, dialog: { type: 'prompt', axWithheld: WORD }, axWithheld: WORD } },
  })
})

test('what a call that is no act throws, an intent\'s error and its attempts are held to the same sentences where a dialog gave rise to them, and are as they came where none did', () => {
  const thrown = new ScreenRefusal('dialog_open', `the page is showing a JavaScript prompt: "${SAYS}". Nothing else reaches the page until it is answered`, { retryable: false, detail: { reason: 'not_sent', dialog: ASKS } })
  const told = { code: 'dialog_open', message: ofDialog('dialog_open: not_sent', SHOWING), retryable: false, detail: { reason: 'not_sent', dialog: { type: 'prompt', axWithheld: WORD }, axWithheld: WORD } }
  // A call to a page by its method, a look at a page, a pointer model on one.
  const held = refusalWithoutDialogWords(thrown, WORD)
  assert.ok(held instanceof ScreenRefusal && held !== thrown)
  assert.deepEqual(held.toJSON(), told)
  // These calls name no element, so a refusal that no dialog gave rise to is as it came, a helper's own among them.
  const stale = refusalFromHelper({ error: 'stale_ref', detail: 'e3 changed since it was read: its name was "Save" and is now "Save the draft to Harbour Office"; read it again', retryable: false })
  const bug = new TypeError(`${SAYS} is not a function`)
  for (const other of [stale, bug, SAYS, undefined]) assert.equal(refusalWithoutDialogWords(other, WORD), other)
  // A caller that is given the page's text has no word, and gets what was thrown.
  assert.equal(refusalWithoutDialogWords(thrown, undefined), thrown)
  assert.equal(refusalWithoutTreeText(thrown, undefined), thrown)

  // An intent's error: the same, with what else the route said of how far it got.
  const error = { code: 'dialog_open' as const, message: thrown.message, retryable: false, detail: { reason: 'delivery_unknown', dialog: ASKS, pressesSent: 1, releasesSent: 1, typedChars: 0 } }
  assert.deepEqual(refusedWithoutDialogWords(error, 'needs_approval'), {
    code: 'dialog_open', message: ofDialog('dialog_open: delivery_unknown', SHOWING + PART_WAY, 'needs_approval'), retryable: false,
    detail: { reason: 'delivery_unknown', pressesSent: 1, releasesSent: 1, typedChars: 0, dialog: { type: 'prompt', axWithheld: 'needs_approval' }, axWithheld: 'needs_approval' },
  })
  const notFound = { code: 'not_found', message: 'nothing on the page is named "Harbour Office"', detail: { matches: 0 } }
  assert.equal(refusedWithoutDialogWords(notFound, WORD), notFound)

  // An attempt keeps a refusal's code and sentence and not its detail: one that a dialog ended is said from the kind
  // the session gives it, or from none, and every other attempt is as it was.
  const ended = { backend: 'cdp', ok: false, ms: 4, code: 'dialog_open', message: thrown.message }
  assert.deepEqual(attemptWithoutDialogWords(ended, 'prompt', WORD), { backend: 'cdp', ok: false, ms: 4, code: 'dialog_open', message: ofDialog('dialog_open', SHOWING) })
  assert.deepEqual(attemptWithoutDialogWords(ended, undefined, WORD).message,
    ofDialog('dialog_open', 'The page is showing a JavaScript dialog, and nothing else reaches the page until it is answered: act dialog with name accept or dismiss.'))
  for (const other of [{ backend: 'ax', ok: false, ms: 2, code: 'not_found', message: 'no element is named "Book"' }, { backend: 'cdp', ok: true, ms: 3 }]) assert.equal(attemptWithoutDialogWords(other, 'prompt', WORD), other)

  for (const said of [held.toJSON(), refusedWithoutDialogWords(error, WORD), attemptWithoutDialogWords(ended, 'prompt', WORD)]) noneOfIt(said)
})
