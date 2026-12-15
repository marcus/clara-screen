import assert from 'node:assert/strict'
import { test } from 'node:test'
import { refusalFromHelper } from '../src/capabilities/index.ts'
import { refusalWithoutTreeText, withoutTreeText } from '../src/router/act-text.ts'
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
    acted: { role: 'button', label: 'Save the draft to Harbour Office', labelLeft: 40 },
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
  const { acted: _acted, choice: _choice, menuItem: _item, menuItems: _items, matchedMenu: _menu, picked: _picked, raw: _raw, ...stays } = answer
  assert.deepEqual(held, {
    ...stays,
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
  // An act over DevTools: what it wrote to the page, and the dialog the page shows, which the window list shows too.
  const page = { methodUsed: 'cdp', raw: {}, dialog: { type: 'alert', message: 'Saved' }, pressesSent: 1, releasesSent: 1, sent: true }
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
