import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ScreenRefusal } from '../src/index.ts'
import {
  BINDING_FIELDS, MAX_BINDING_CANDIDATES, MAX_BOUND_TEXT_BYTES, bindingForm, planBindings, refOfRead, standIn, unreadValue, valueOfRead, windowOfListing, windowOfOpen,
} from '../src/router/bindings.ts'
import type { BindingUse, PlannedStep } from '../src/router/bindings.ts'

const refused = (run: () => unknown): ScreenRefusal => {
  try { run() } catch (error) { assert.ok(error instanceof ScreenRefusal, String(error)); return error }
  return assert.fail('nothing was refused')
}
/** What planBindings says of a batch: every refusal of it is bad_request. */
const said = (steps: PlannedStep[], hold = false): string => {
  const error = refused(() => planBindings(steps, hold))
  assert.equal(error.code, 'bad_request')
  return error.message
}
const windows = (as?: string): PlannedStep => ({ tool: 'desktop_windows', args: { app: 'Ferry Desk' }, ...(as ? { as } : {}) })
const search = (as: string, window: unknown = 11, args: object = { exactName: 'Pier' }): PlannedStep => ({ tool: 'desktop_ax', args: { window, ...args }, as })
const press = (window: unknown, target: unknown = 'ref:e3', as?: string): PlannedStep => ({ tool: 'desktop_act', args: { act: 'press', window, target }, ...(as ? { as } : {}) })
const type = (window: unknown, text: unknown, target?: unknown): PlannedStep => ({ tool: 'desktop_act', args: { act: 'type', window, text, ...(target !== undefined ? { target } : {}) } })
const use = (text: string, from = 0): BindingUse => { const form = bindingForm(text)!; return { text, name: form.name, field: form.field as BindingUse['field'], from } }

test('a batch that names no step has no bindings: a text that looks like one is that text', () => {
  assert.equal(planBindings([windows(), type(11, '$w.value'), press('$w.window', '$w.ref')]), undefined)
  assert.equal(planBindings([]), undefined)
  assert.deepEqual(bindingForm('$w.window'), { name: 'w', field: 'window' })
  for (const text of ['$new', '$w', 'w.window', '$w.window ', ' $w.window', '$5.00', '$w.window.title', 11, null, undefined, { ref: '$w.ref' }]) assert.equal(bindingForm(text), undefined, String(text))
})

test('a name is a short lowercase word, said once, and never one of the windows an act opened', () => {
  for (const as of ['W', '1st', 'two words', 'a-b', '', 'x'.repeat(33), 7, null, ['w'], { name: 'w' }]) {
    assert.match(said([{ ...windows(), as }]), /^steps\[0\]: as is a name for this step: a lowercase letter, then up to 31 more lowercase letters, digits or underscores, not /, String(as))
  }
  for (const as of ['w', 'email_2', 'x'.repeat(32)]) assert.ok(planBindings([windows(as)]), as)
  assert.equal(said([windows('new')]), 'steps[0]: as cannot be "new": "$new" and "$opened" are the window an act opened')
  assert.equal(said([windows(), press(11, 'ref:e3', 'opened')]), 'steps[1]: as cannot be "opened": "$new" and "$opened" are the window an act opened')
  assert.equal(said([windows('w'), search('w')]), 'steps[1]: as "w" is the name of steps[0] already')
})

test('a binding names a step before it and a field of that step, in the place the field goes', () => {
  const w = windows('w'), email = search('email', '$w.window')
  // A name nobody has. Anywhere but window, the way to send those characters is said too.
  assert.equal(said([w, press('$v.window')]), 'steps[1]: window "$v.window" names no step. Named in this batch: w')
  assert.equal(said([w, email, press('$w.window', '$emial.ref')]), 'steps[2]: target "$emial.ref" names no step. Named in this batch: w, email. To send those characters themselves, use a batch that names no step')
  assert.equal(said([w, type(11, '$W.value', 'ref:e3')]), 'steps[1]: text "$W.value" names no step. Named in this batch: w. To send those characters themselves, use a batch that names no step')
  // A step is asked only for what a step before it found.
  assert.equal(said([press('$w.window'), w]), 'steps[0]: window "$w.window" is asked of steps[1], which runs after this one: name an earlier step')
  assert.equal(said([{ ...press('$a.window'), as: 'a' }]), 'steps[0]: window "$a.window" is asked of steps[0], which is this step: name an earlier step')
  // A field that is not one of the four, in either spelling.
  assert.equal(said([w, press('$w.title')]), `steps[1]: window "$w.title": a named step has ${BINDING_FIELDS.join(', ')}, not title`)
  assert.equal(said([w, press('$w.Window')]), 'steps[1]: window "$w.Window": a named step has window, opened, ref, value, not Window')
  // Each field has one place.
  assert.equal(said([w, email, press('$email.ref')]), 'steps[2]: "$email.ref" goes in target, not in window')
  assert.equal(said([w, email, press('$w.window', '$w.window')]), 'steps[2]: "$w.window" goes in window, not in target')
  assert.equal(said([w, email, type('$w.window', '$email.ref', 'ref:e3')]), 'steps[2]: "$email.ref" goes in target, not in text')
  assert.equal(said([w, email, press('$w.window', '$email.value')]), 'steps[2]: "$email.value" goes in text, not in target')
  // Anywhere else a string that names one of the batch's steps would be sent as written, so it is refused. One
  // that names none is some other text, and is left alone.
  assert.equal(said([w, { tool: 'desktop_ax', args: { window: 11, query: '$w.window' } }]), 'steps[1]: query "$w.window": a binding goes in window, target or text of a step, and nowhere else')
  assert.equal(said([w, email, { tool: 'desktop_intent', args: { verb: 'drag', window: 11, from: '$email.ref', to: 'ref:e9' } }]), 'steps[2]: from "$email.ref": a binding goes in window, target or text of a step, and nowhere else')
  assert.equal(said([w, email, { tool: 'desktop_act', args: { act: 'keys', window: 11, keys: '$email.value', target: 'ref:e3' } }]), 'steps[2]: keys "$email.value": a binding goes in window, target or text of a step, and nowhere else')
  assert.ok(planBindings([w, { tool: 'desktop_ax', args: { window: 11, query: '$total.due' } }]))
  // A target is bound as the string. Inside an object it would be sent as a ref of that name.
  assert.equal(said([w, email, press('$w.window', { ref: '$email.ref' })]), 'steps[2]: target {ref: "$email.ref"}: write a bound target as the string "$email.ref"')
  assert.ok(planBindings([w, press(11, { ref: '$other.ref' })]), 'a ref that names no step of the batch is the ref it says')
})

test('a bound value goes only to the tools and kinds that take one', () => {
  const w = windows('w'), email = search('email')
  assert.equal(said([w, { tool: 'desktop_cdp', args: { window: '$w.window', method: 'Page.reload' } }]),
    'steps[1]: "$w.window" is a window for desktop_ax, desktop_look, desktop_read_text, desktop_window, desktop_consent, desktop_act, desktop_intent, desktop_vla, desktop_note, not for desktop_cdp')
  assert.match(said([w, { tool: 'desktop_lease', args: { action: 'release', window: '$w.window' } }]), /^steps\[1\]: "\$w\.window" is a window for .*, not for desktop_lease$/)
  assert.match(said([press(11, 'ref:e3', 'p'), { tool: 'desktop_clipboard', args: { action: 'copy', window: '$p.opened' } }]), /^steps\[1\]: "\$p\.opened" is a window for .*, not for desktop_clipboard$/)
  assert.equal(said([email, { tool: 'desktop_vla', args: { window: 11, instruction: 'Press it', target: '$email.ref' } }]), 'steps[1]: "$email.ref" is a target for desktop_act and desktop_intent, not for desktop_vla')
  const text = 'is the text of a type or set_value act, or of a set_field or choose intent, and of nothing else'
  assert.equal(said([email, { tool: 'desktop_act', args: { act: 'keys', window: 11, text: '$email.value', target: 'ref:e3' } }]), `steps[1]: "$email.value" ${text}`)
  assert.equal(said([email, { tool: 'desktop_act', args: { act: 'dialog', window: -1, name: 'accept', text: '$email.value' } }]), `steps[1]: "$email.value" ${text}`)
  assert.equal(said([email, { tool: 'desktop_clipboard', args: { action: 'write', text: '$email.value' } }]), `steps[1]: "$email.value" ${text}`)
  for (const step of [type(11, '$email.value', 'ref:e3'), { tool: 'desktop_act', args: { act: 'set_value', window: 11, target: 'ref:e3', text: '$email.value' } },
    { tool: 'desktop_intent', args: { verb: 'set_field', window: 11, target: 'Pier', text: '$email.value' } }, { tool: 'desktop_intent', args: { verb: 'choose', window: 11, target: 'Deck', text: '$email.value' } }]) {
    assert.deepEqual(planBindings([email, step])!.uses.get(1), { text: { text: '$email.value', name: 'email', field: 'value', from: 0 } })
  }
})

test('a field is asked only of a step that can give it', () => {
  // window: a step with a window, or a listing, or an open.
  assert.equal(said([{ tool: 'desktop_health', args: {}, as: 'h' }, press('$h.window')]), 'steps[1]: "$h.window": steps[0] (desktop_health) has no window to give')
  assert.equal(said([{ tool: 'desktop_lease', args: { action: 'hold', window: 'foreground' }, as: 'l' }, press('$l.window')]), 'steps[1]: "$l.window": steps[0] (desktop_lease) has no window to give')
  assert.equal(said([{ tool: 'desktop_windows', args: { app: 'Ferry Desk', gone: true, waitMs: 500 }, as: 'w' }, press('$w.window')]), 'steps[1]: "$w.window": steps[0] waits for windows to go and lists none')
  for (const step of [windows('s'), { tool: 'desktop_open', args: { app: 'Ferry Desk' }, as: 's' }, search('s'), press(11, 'ref:e3', 's'), press('$new', 'ref:e3', 's'),
    { tool: 'desktop_look', args: { window: '11' }, as: 's' }]) {
    assert.equal(planBindings([press(11), step, press('$s.window')])!.uses.get(2)!.window!.from, 1, step.tool)
  }
  // opened: an act or an intent.
  assert.equal(said([search('s'), press('$s.opened')]), 'steps[1]: "$s.opened": it is the window an act or intent opened, and steps[0] is a desktop_ax')
  assert.equal(said([windows('w'), press('$w.opened')]), 'steps[1]: "$w.opened": it is the window an act or intent opened, and steps[0] is a desktop_windows')
  const plan = planBindings([press(11, 'ref:e3', 'a'), { tool: 'desktop_intent', args: { verb: 'click', window: '$a.opened', target: 'Next' }, as: 'b' }, press('$b.opened'), press('$a.opened')])!
  assert.deepEqual([[...plan.openers], [...plan.names]], [[0, 1], [['a', 0], ['b', 1]]])
  // ref and value: the one match of a search for a whole name.
  for (const field of ['ref', 'value']) {
    const asks = field === 'ref' ? (from: PlannedStep) => [from, press(11, `$s.${field}`)] : (from: PlannedStep) => [from, type(11, `$s.${field}`, 'ref:e3')]
    assert.equal(said(asks(press(11, 'ref:e3', 's'))), `steps[1]: "$s.${field}": it is of the one match of a desktop_ax search by exactName, and steps[0] is a desktop_act`)
    for (const none of [{}, { ref: 'e3' }, { exactName: '' }, { skeleton: true }]) {
      assert.equal(said(asks(search('s', 11, none))), `steps[1]: "$s.${field}": it is of the one match of a search by exactName, and steps[0] has no exactName`, JSON.stringify(none))
    }
    // A read says which element it matched of a search for a whole name alone. One by query or role answers lines,
    // so a ref asked of it would be refused every time the batch ran: it is refused before step one, with the way on.
    const whole = (by: string) => `steps[1]: "$s.${field}": it is of the one match of a search by exactName, and steps[0] searches by ${by}: only a search for a whole name says which element matched. Give steps[0] exactName, with role to tell two of a name apart`
    assert.equal(said(asks(search('s', 11, { query: 'pier' }))), whole('query'))
    assert.equal(said(asks(search('s', 11, { role: 'textfield' }))), whole('role'))
    assert.equal(said(asks(search('s', 11, { query: 'pier', role: 'textfield' }))), whole('query'))
    assert.equal(said(asks(search('s', 11, { query: 'pier', exactName: '' }))), whole('query'))
    assert.equal(said(asks(search('s', 11, { exactName: 'Pier', gone: true, waitMs: 500 }))), `steps[1]: "$s.${field}": steps[0] waits for its match to go and finds none`)
    assert.equal(said(asks(search('s', -1))), `steps[1]: "$s.${field}": steps[0] reads a page, and a page read gives no refs: aim by name there`)
    // A whole name, with a role or without. (The batch reads desktop_ax's other spelling of it, exact_name, as this one before it plans.)
    for (const filter of [{ exactName: 'Pier' }, { exactName: 'Pier', role: 'textfield' }]) assert.ok(planBindings(asks(search('s', 11, filter))), JSON.stringify(filter))
  }
  // The step's window is its own whatever it searches by, or when it searches for nothing.
  for (const filter of [{ query: 'pier' }, { role: 'textfield' }, {}]) assert.equal(planBindings([search('s', 11, filter), press('$s.window')])!.uses.get(1)!.window!.from, 0, JSON.stringify(filter))
})

test('a ref is used in the window it was read in, as far as that is known before step one', () => {
  assert.equal(said([search('s', 11), press(12, '$s.ref')]), 'steps[1]: "$s.ref" was read in window 11 (steps[0]) and this step is in window 12: a ref belongs to the window it was read in')
  assert.equal(said([search('s', '11'), press(12, '$s.ref')]), 'steps[1]: "$s.ref" was read in window 11 (steps[0]) and this step is in window 12: a ref belongs to the window it was read in')
  assert.ok(planBindings([search('s', 11), press('11', '$s.ref')]))
  // Either window not a number yet: known when the step runs.
  assert.ok(planBindings([windows('w'), search('s', '$w.window'), press(12, '$s.ref'), press('$w.window', '$s.ref')]))
  assert.ok(planBindings([press(11), search('s', '$new'), press('$new', '$s.ref')]))
  // A value may go to another window: that is what it is for.
  assert.ok(planBindings([search('s', 11), type(12, '$s.value', 'ref:e3')]))
})

test('the two rules that are worked out from window numbers before step one never meet a bound window', () => {
  const w = windows('w')
  // The window a held foreground is for is the first one a step names.
  assert.equal(said([w, search('s', '$w.window'), press(11)], true), 'holdForeground holds the window of the first step that names one, and steps[1] names "$w.window", which is not known before the batch runs: give that step a window number')
  assert.ok(planBindings([w, search('s', 11), press('$w.window')], true), 'a later step may bind its window')
  assert.ok(planBindings([w, search('s', '$w.window'), press(11)], false))
  // Keys and text that name no target go where the keyboard is, and the click before them in their window is held to its effect.
  const why = 'the click before such keys is held to its effect by window number, worked out before step one'
  assert.equal(said([w, type('$w.window', 'Pier 4')]), `steps[1]: type with no target in "$w.window": ${why}. Give this step a target, or a window number`)
  assert.equal(said([w, { tool: 'desktop_act', args: { act: 'keys', window: '$w.window', keys: 'return' } }]), `steps[1]: keys with no target in "$w.window": ${why}. Give this step a target, or a window number`)
  assert.equal(said([press(11, 'ref:e3', 'p'), type('$p.opened', 'Pier 4')]), `steps[1]: type with no target in "$p.opened": ${why}. Give this step a target, or a window number`)
  assert.equal(said([w, press('$w.window'), search('s', 11), type(11, 'Pier 4')]),
    `steps[3]: type with no target after steps[1] clicked in "$w.window", which may be this window: ${why}. Give this step a target, or steps[1] a window number`)
  assert.equal(said([w, { tool: 'desktop_intent', args: { verb: 'click', window: '$w.window', target: 'Next' } }, { tool: 'desktop_act', args: { act: 'keys', window: '$new', keys: 'return' } }]),
    `steps[2]: keys with no target after steps[1] clicked in "$w.window", which may be this window: ${why}. Give this step a target, or steps[1] a window number`)
  // With a target they go to it, and a bound step that is no click or press is none to wait for.
  assert.ok(planBindings([w, press('$w.window'), type('$w.window', 'Pier 4', 'ref:e5'), type(11, 'Pier 4', 'ref:e5')]))
  assert.ok(planBindings([w, type('$w.window', 'Pier 4', 'ref:e5'), search('s', '$w.window'), type(11, 'Pier 4')]))
  assert.ok(planBindings([w, press(11), type(11, 'Pier 4')]), 'steps with numbers are as they were')
})

test('a plan says what each step binds, and each bound value stands in by its type before step one', () => {
  const steps: PlannedStep[] = [
    windows('w'),
    search('email', '$w.window', { exactName: 'Email', role: 'textfield' }),
    { tool: 'desktop_intent', args: { window: '$w.window', verb: 'set_field', target: '$email.ref', text: 'ada@example.com' } },
    { tool: 'desktop_intent', args: { window: '$w.window', verb: 'click', target: { exactName: 'Create account', role: 'button' } }, as: 'go' },
    { tool: 'desktop_ax', args: { window: '$go.opened', exactName: 'Welcome' }, as: 'hello' },
    { tool: 'desktop_act', args: { act: 'type', window: 12, target: 'ref:e5', text: '$hello.value' } },
  ]
  const plan = planBindings(steps)!
  assert.deepEqual([...plan.names], [['w', 0], ['email', 1], ['go', 3], ['hello', 4]])
  assert.deepEqual([...plan.openers], [3])
  assert.deepEqual([...plan.uses.keys()], [1, 2, 3, 4, 5])
  assert.deepEqual(plan.uses.get(2), { window: { text: '$w.window', name: 'w', field: 'window', from: 0 }, target: { text: '$email.ref', name: 'email', field: 'ref', from: 1 } })
  assert.deepEqual(plan.uses.get(4), { window: { text: '$go.opened', name: 'go', field: 'opened', from: 3 } })
  assert.deepEqual(standIn(steps[2]!.args, plan.uses.get(2)!), { window: 1, verb: 'set_field', target: 'ref:e1', text: 'ada@example.com' })
  assert.deepEqual(standIn(steps[5]!.args, plan.uses.get(5)!), { act: 'type', window: 12, target: 'ref:e5', text: 'x' })
  assert.equal(steps[2]!.args.target, '$email.ref', 'the step itself is left as it was written')
})

const listed = (window: number, title: string, width = 800, height = 600) => ({ window, app: 'Ferry Desk', bundle: 'com.example.ferrydesk', title, frame: { x: 40, y: 38, width, height }, onScreen: true })

test('window is the one window a listing or an open named, and none or several is a refusal with what there was', () => {
  const w = use('$w.window')
  assert.equal(windowOfListing(w, { windows: [listed(4800, 'Timetable')] }), 4800)
  assert.equal(windowOfListing(w, { lines: ['4802 Ferry Desk "Fares" @40,38 800×600 front'], waitedMs: 120 }), 4802)
  assert.equal(windowOfListing(w, { lines: ['-3 Ferry Desk "Fares" @0,0 800×600'] }), -3)

  for (const result of [{ windows: [] }, { lines: [] }, {}, undefined, 'none']) {
    const none = refused(() => windowOfListing(w, result))
    assert.deepEqual([none.code, none.message, none.detail], ['no_window', '"$w.window" names no window: steps[0] listed none', { binding: '$w.window', from: 0, reason: 'none', matches: 0 }])
  }
  const two = refused(() => windowOfListing(use('$w.window', 3), { windows: [listed(4800, 'Timetable'), listed(4802, '', 480, 320)] }))
  assert.equal(two.code, 'stale_ref')
  assert.equal(two.message, '"$w.window" names 2 windows where one was expected: 4800 "Timetable" 800×600, 4802 (no title) 480×320. Use the number of the one you mean, or narrow steps[3] until it lists one')
  assert.deepEqual(two.detail, { binding: '$w.window', from: 3, reason: 'several', matches: 2, candidates: [{ window: 4800, title: 'Timetable', width: 800, height: 600 }, { window: 4802, title: '', width: 480, height: 320 }] })
  const lines = refused(() => windowOfListing(w, { lines: ['4800 Ferry Desk "Timetable" @40,38 800×600 front', '4802 Ferry Desk "Fares" @40,38 800×600'] }))
  assert.deepEqual([lines.code, lines.detail?.candidates], ['stale_ref', ['4800 Ferry Desk "Timetable" @40,38 800×600 front', '4802 Ferry Desk "Fares" @40,38 800×600']])
  // A long list is named in part, and counted whole.
  const many = refused(() => windowOfListing(w, { windows: Array.from({ length: 11 }, (_, i) => listed(4800 + i, `Sailing ${i}`)) }))
  assert.deepEqual([(many.detail?.candidates as unknown[]).length, many.detail?.matches], [MAX_BINDING_CANDIDATES, 11])
  assert.match(many.message, /^"\$w\.window" names 11 windows where one was expected: 4800 "Sailing 0" 800×600, .*4807 "Sailing 7" 800×600 and 3 more\. Use the number/)

  // An orient call lists all that fit and names the one it chose: that one, and none when it chose none.
  const two4 = ['4800 Ferry Desk "Timetable" @40,38 800×600 front', '4802 Ferry Desk "Fares" @40,38 800×600']
  assert.equal(windowOfListing(w, { lines: two4, orient: { window: 4802, rule: 'first', others: [4800], down: {} } }), 4802)
  const chose = refused(() => windowOfListing(w, { lines: two4.slice(0, 1), orient: { reason: 'none_on_screen', message: 'every window that fits is minimized or off screen, so none was read', down: {} } }))
  assert.deepEqual([chose.code, chose.message, chose.detail], ['no_window', '"$w.window" names no window: steps[0] chose none to start in (none_on_screen)', { binding: '$w.window', from: 0, reason: 'none', matches: 0 }])
  assert.equal(refused(() => windowOfListing(w, { lines: [], orient: { reason: 'no_window', down: {} } })).message, '"$w.window" names no window: steps[0] chose none to start in (no_window)')

  const t = use('$t.window')
  // An open with a page names its window. An app is the one window it shows.
  assert.equal(windowOfOpen(t, { app: 'Ferry Desk', window: -2, windows: [listed(-2, 'Fares')], url: 'https://example.com/fares' }), -2)
  assert.equal(windowOfOpen(t, { app: 'Ferry Desk', windows: [listed(4800, 'Timetable')], waitedMs: 300 }), 4800)
  const late = refused(() => windowOfOpen(t, { app: 'Ferry Desk', windows: [], waitedMs: 5000, timedOut: true, running: true }))
  assert.deepEqual([late.code, late.message], ['no_window', '"$t.window" names no window: steps[0] showed none in its wait'])
  assert.equal(refused(() => windowOfOpen(t, { app: 'Ferry Desk', windows: [] })).message, '"$t.window" names no window: steps[0] showed none')
  const both = refused(() => windowOfOpen(t, { app: 'Ferry Desk', windows: [listed(4800, 'Timetable'), listed(4802, 'Fares')] }))
  assert.deepEqual([both.code, both.detail?.matches, (both.detail?.candidates as { window: number }[]).map(c => c.window)], ['stale_ref', 2, [4800, 4802]])
})

const read = (extra: object = {}) => ({ window: 11, text: 'e7 AXTextField "Pier" @20,30 120×22', refs: 1, truncated: false, generation: 4, ...extra })

test('ref is the one match of a search, and only a read that says it had one gives it', () => {
  const s = use('$s.ref', 1)
  assert.equal(refOfRead(s, read({ uniqueRef: 'e7' })), 'e7')
  const none = refused(() => refOfRead(s, read({ text: '', refs: 0 })))
  assert.deepEqual([none.code, none.message, none.detail], ['stale_ref', '"$s.ref" names no element: steps[1] matched none', { binding: '$s.ref', from: 1, reason: 'none', matches: 0 }])
  const away = refused(() => refOfRead(s, read({ text: '', refs: 0, offscreen: 14 })))
  assert.deepEqual([away.message, away.detail?.offscreen], ['"$s.ref" names no element: steps[1] matched none, and 14 out of view were not read (offscreen: true reads them)', 14])
  const two = refused(() => refOfRead(s, read({ text: 'e7 AXTextField "Pier"\n  e9 AXTextField "Pier (return)"\n', refs: 2 })))
  assert.deepEqual([two.code, two.message], ['stale_ref', '"$s.ref" names 2 elements where one was expected. Use the ref of the one you mean, from the text of steps[1], or narrow that search'])
  assert.deepEqual(two.detail, { binding: '$s.ref', from: 1, reason: 'several', matches: 2, candidates: ['e7 AXTextField "Pier"', 'e9 AXTextField "Pier (return)"'] })
  // One match in a read that was cut short is not known to be the only one, and the read does not say it is.
  const cut = refused(() => refOfRead(s, read({ truncated: true })))
  assert.deepEqual([cut.code, cut.detail?.reason], ['stale_ref', 'cut'])
  assert.match(cut.message, /^"\$s\.ref" names no one element: the read of steps\[1\] was cut short/)
  // A line of a page read has no ref.
  const page = refused(() => refOfRead(s, { window: -1, text: 'textbox "Pier" @20,30 120×22', refs: 1, truncated: false }))
  assert.deepEqual([page.code, page.detail?.reason, page.message], ['stale_ref', 'no_ref', '"$s.ref" names no ref: the one match of steps[1] has none, as a line of a page read has none. Aim by name there'])
  // Nor is a ref taken from the line of a read that did not say which element it matched, though the line starts with one.
  assert.equal(refused(() => refOfRead(s, read())).detail?.reason, 'no_ref')
  // Many matches: a few lines to choose from, each cut.
  const long = refused(() => refOfRead(s, read({ refs: 12, text: Array.from({ length: 12 }, (_, i) => `e${i} AXStaticText "${'Sailing '.repeat(40)}${i}"`).join('\n') })))
  const candidates = long.detail?.candidates as string[]
  assert.deepEqual([candidates.length, candidates.every(line => line.length === 161 && line.endsWith('…'))], [MAX_BINDING_CANDIDATES, true])
  for (const result of [undefined, null, 'e7', {}]) assert.equal(refused(() => refOfRead(s, result)).detail?.reason, 'none')
})

test('value is the whole value of that match, from a read of it by its ref: a static text is what it shows, and a value that is missing, empty, secret or cut is refused', () => {
  const d = use('$d.value', 2)
  // What a read by ref answers: the element's own text, line breaks and quotes kept.
  const element = (extra: object) => ({ window: 4800, text: '', refs: 1, truncated: false, element: { ref: 'e7', role: 'AXTextField', label: 'Pier', ...extra } })
  const value = (read: unknown) => valueOfRead(d, 'e7', read)
  assert.equal(value(element({ value: 'Pier 4' })), 'Pier 4')
  assert.equal(value(element({ value: 'Pier 4\nNorth "quay"' })), 'Pier 4\nNorth "quay"')
  // A static text is named by what it shows and has no value beside it.
  assert.equal(value(element({ role: 'AXStaticText', label: '111' })), '111')
  assert.equal(value(element({ role: 'statictext', label: '07:40', value: '07:40 from pier 4' })), '07:40 from pier 4')
  const reason = (read: unknown): unknown[] => { const e = refused(() => value(read)); return [e.code, e.detail?.reason, e.message] }
  // The read has to be of that match: a search says of its only match a line, and its own text only where the line was cut.
  const nothing = '"$d.value" names no value: the read of e7, the match of steps[2], says nothing of that element'
  for (const read of [undefined, {}, { text: 'e7 AXTextField "Pier"', refs: 1, uniqueRef: 'e7' }, element({ ref: 'e9', value: 'Pier 4' })]) assert.deepEqual(reason(read), ['stale_ref', 'no_value', nothing])
  assert.deepEqual(reason(element({ role: 'AXButton', label: 'Depart' })), ['stale_ref', 'no_value', '"$d.value" names no value: the match of steps[2], e7 AXButton, says none beside its name'])
  assert.deepEqual(reason(element({ value: '' })), ['stale_ref', 'empty', '"$d.value" names an empty value: the match of steps[2], e7 AXTextField, has nothing in it'])
  assert.deepEqual(reason(element({ role: 'AXStaticText', label: '' })), ['stale_ref', 'empty', '"$d.value" names an empty value: the match of steps[2], e7 AXStaticText, has nothing in it'])
  // A password field: nothing of it is read, whatever the read holds.
  assert.deepEqual(reason(element({ secure: true, value: 'tern-4' })), ['stale_ref', 'secure', '"$d.value" names no value: the match of steps[2] is a password field, and its value is not read'])
  // Half a value in a field reads like the value: one that was cut, or is longer than a value may be, is not written.
  const over = `"$d.value" names a value of more than ${MAX_BOUND_TEXT_BYTES} bytes, which is not written in part. Read e7 by ref with desktop_ax and send its text`
  assert.deepEqual(reason(element({ value: 'Pier 4', valueLeft: 900 })), ['stale_ref', 'value_cut', over])
  assert.deepEqual(reason(element({ value: 'Pier 4', valueLeft: null })), ['stale_ref', 'value_cut', over])
  assert.deepEqual(reason(element({ role: 'AXStaticText', label: 'Sailings', labelLeft: 40 })), ['stale_ref', 'value_cut', over])
  assert.deepEqual(reason(element({ value: 'é'.repeat(MAX_BOUND_TEXT_BYTES / 2) + 'x' })), ['stale_ref', 'value_cut', over])
  assert.equal(value(element({ value: 'é'.repeat(MAX_BOUND_TEXT_BYTES / 2) })).length, MAX_BOUND_TEXT_BYTES / 2, 'a value of exactly that many bytes is whole')
  // Which element that is, the search of the named step says, and its refusals come under the value's own name.
  assert.equal(refused(() => refOfRead(d, read({ text: '', refs: 0 }))).message, '"$d.value" names no element: steps[2] matched none')
  assert.equal(refused(() => refOfRead(d, read({ refs: 2 }))).detail?.reason, 'several')

  // A read by ref that was refused refuses the step with the read's own code, and says which binding and which read.
  const stale = unreadValue(d, 'e7', new ScreenRefusal('stale_ref', 'ref e7 names no element of window 4800 now', { detail: { window: 4800 } }))
  assert.deepEqual([stale.code, stale.message, stale.detail], ['stale_ref', '"$d.value" was not read: the read of e7, the match of steps[2], was refused: ref e7 names no element of window 4800 now',
    { binding: '$d.value', from: 2, reason: 'unread', ref: 'e7', read: { window: 4800 } }])
  const denied = unreadValue(d, 'e7', new ScreenRefusal('policy_denied', 'observe.ax is not allowed'))
  assert.deepEqual([denied.code, denied.detail], ['policy_denied', { binding: '$d.value', from: 2, reason: 'unread', ref: 'e7' }])
})
