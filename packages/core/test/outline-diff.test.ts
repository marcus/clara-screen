import assert from 'node:assert/strict'
import { test } from 'node:test'
import { diffOutlines, fitChanged, topLines } from '../src/router/outline-diff.ts'
import type { Changed, ChangedLines } from '../src/router/types.ts'

const text = (...lines: string[]): string => lines.join('\n')
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

const FORM = text(
  'e1 AXWindow "Notes" @0,0 800×600',
  '  e2 AXButton "Save" press @10,10 60×24',
  '  e3 AXTextField "Name" value="Ada" @10,50 200×24',
  '  e4 AXStaticText "Draft" @10,90 100×18',
  '  e5 AXButton "Close" press @700,10 60×24',
)

test('a window: the lines that appeared, went and were updated, by ref', () => {
  const after = text(
    'e1 AXWindow "Notes" @0,0 800×600',
    '  e2 AXButton "Save" press disabled @10,10 60×24',
    '  e3 AXTextField "Name" value="Ada Lovelace" @10,50 200×24',
    '  e5 AXButton "Close" press @700,10 60×24',
    '  e6 AXStaticText "Saved" @10,90 100×18',
    '    e7 AXButton "Undo" press @120,90 60×18',
  )
  assert.deepEqual(diffOutlines({ text: FORM }, { text: after }), {
    // As the read writes them, without their indent: a ref here is one to act on.
    appeared: ['e6 AXStaticText "Saved" @10,90 100×18', 'e7 AXButton "Undo" press @120,90 60×18'],
    // A line that went is named, not repeated: its value and its place are of no use any more.
    gone: ['e4 AXStaticText "Draft"'],
    updated: ['e2 AXButton "Save" press disabled @10,10 60×24', 'e3 AXTextField "Name" value="Ada Lovelace" @10,50 200×24'],
  })
})

test('two reads that list the same say so with three empty lists', () => {
  assert.deepEqual(diffOutlines({ text: FORM }, { text: FORM }), { appeared: [], gone: [], updated: [] })
})

test('a line that only moved, left the view or took the keyboard is not updated, and focus says where the keyboard is', () => {
  const after = text(
    'e1 AXWindow "Notes" @0,0 900×700',
    '    e2 AXButton "Save" press @10,410 60×24',
    '  e3 AXTextField "Name" value="Ada" focused @10,450 200×24',
    '  e4 AXStaticText "Draft" offscreen @10,790 100×18',
    '  e5 AXButton "Close" press @800,10 60×24',
  )
  assert.deepEqual(diffOutlines({ text: FORM }, { text: after }), { appeared: [], gone: [], updated: [], focus: 'e3 AXTextField "Name"' })
  // The keyboard moving on is no update either, of the line it left or of the one it went to.
  const moved = after.replace(' focused', '').replace('press @800', 'press focused @800')
  assert.deepEqual(diffOutlines({ text: after }, { text: moved }), { appeared: [], gone: [], updated: [], focus: 'e5 AXButton "Close"' })
})

test('a label and a value are the app\'s words: they are compared whole and never read as a place or a mark', () => {
  const before = text('e1 AXTextField "Search" value="focused" @10,10 200×24', 'e2 AXStaticText "@1,2 3×4" @10,40 80×18', 'e3 AXButton "Go" press @10,70 40×24')
  const after = text('e1 AXTextField "Search" value="offscreen" @10,10 200×24', 'e2 AXStaticText "@5,6 7×8" @10,40 80×18', 'e3 AXButton "Go" press @10,70 40×24')
  assert.deepEqual(diffOutlines({ text: before }, { text: after }), {
    appeared: [], gone: [],
    updated: ['e1 AXTextField "Search" value="offscreen" @10,10 200×24', 'e2 AXStaticText "@5,6 7×8" @10,40 80×18'],
  })
  // A field whose text is the word is not the field that has the keyboard.
  assert.equal(diffOutlines(undefined, { text: before }).focus, undefined)
})

test('a secure field\'s line has no value, so what was typed into it is in no list', () => {
  const before = text('e1 AXWindow "Sign in" @0,0 400×300', '  e2 AXSecureTextField "Password" @10,50 200×24', '  e3 AXButton "Sign in" press disabled @10,90 80×24')
  const after = text('e1 AXWindow "Sign in" @0,0 400×300', '  e2 AXSecureTextField "Password" focused @10,50 200×24', '  e3 AXButton "Sign in" press @10,90 80×24')
  const diff = diffOutlines({ text: before }, { text: after })
  assert.deepEqual(diff, { appeared: [], gone: [], updated: ['e3 AXButton "Sign in" press @10,90 80×24'], focus: 'e2 AXSecureTextField "Password"' })
  // On a page the line says that the field is filled, and never with what.
  const form = (state: string): string => text('h1 "Sign in" 10,10 200x30', 'input "Name" 10,50 200x24', `input "Password" secure ${state} 10,90 200x24`)
  const page = diffOutlines({ text: form('empty'), page: true }, { text: form('filled'), page: true })
  assert.deepEqual(page, { appeared: ['input "Password" secure filled 10,90 200x24'], gone: ['input "Password" secure empty'] })
})

test('a surface listed at the head of the text and again in the tree is one line', () => {
  const sheet = text(
    'open surfaces:',
    'e9 AXSheet "Save changes?" @100,40 400×160',
    'e1 AXWindow "Notes" @0,0 800×600',
    '  e9 AXSheet "Save changes?" @100,40 400×160',
    '    e10 AXButton "Save" press @380,150 80×24',
    '    e11 AXButton "Cancel" press @290,150 80×24',
    '  e2 AXButton "Save" press @10,10 60×24',
    '  e3 AXTextField "Name" value="Ada" @10,50 200×24',
    '  e4 AXStaticText "Draft" @10,90 100×18',
    '  e5 AXButton "Close" press @700,10 60×24',
  )
  const diff = diffOutlines({ text: FORM }, { text: sheet })
  assert.deepEqual(diff.appeared, ['e9 AXSheet "Save changes?" @100,40 400×160', 'e10 AXButton "Save" press @380,150 80×24', 'e11 AXButton "Cancel" press @290,150 80×24'])
  assert.deepEqual([diff.gone, diff.updated, diff.replaced], [[], [], undefined])
})

test('a read that was cut does not say what went, and is not taken for another view', () => {
  const cut = text('e1 AXWindow "Notes" @0,0 800×600', '  e8 AXStaticText "New" @10,10 60×18', '… 4 more elements not listed')
  assert.deepEqual(diffOutlines({ text: FORM }, { text: cut, cut: true }), { appeared: ['e8 AXStaticText "New" @10,10 60×18'], updated: [] })
  // The same read, whole: four of the five earlier lines are gone, which is another view.
  assert.deepEqual(diffOutlines({ text: FORM }, { text: cut }), { appeared: ['e1 AXWindow "Notes" @0,0 800×600', 'e8 AXStaticText "New" @10,10 60×18'], replaced: true })
})

test('replaced: no earlier read, refs of another generation, or more than half of the earlier lines gone', () => {
  const lines = FORM.split('\n').map(line => line.trim())
  assert.deepEqual(diffOutlines(undefined, { text: FORM }), { appeared: lines, replaced: true })
  // After a resize the helper starts a generation: every ref is new, and none of them names what it named.
  assert.deepEqual(diffOutlines({ text: FORM, generation: 1 }, { text: FORM, generation: 2 }), { appeared: lines, replaced: true })
  assert.deepEqual(diffOutlines({ text: FORM, generation: 2 }, { text: FORM, generation: 2 }), { appeared: [], gone: [], updated: [] })
  // Two of five gone is the same view with two lines less. Three of five is not.
  const less = (n: number): string => FORM.split('\n').slice(0, 5 - n).join('\n')
  assert.deepEqual(diffOutlines({ text: FORM }, { text: less(2) }), { appeared: [], gone: ['e4 AXStaticText "Draft"', 'e5 AXButton "Close"'], updated: [] })
  assert.deepEqual(diffOutlines({ text: FORM }, { text: less(3) }), { appeared: lines.slice(0, 2), replaced: true })
  // A page and a window have no line in common.
  assert.deepEqual(diffOutlines({ text: FORM }, { text: 'button "Save" 10,10 60x24', page: true }), { appeared: ['button "Save" 10,10 60x24'], replaced: true })
  // Lines that were added change nothing about the view they were added to.
  const more = text(FORM, ...Array.from({ length: 9 }, (_, i) => `  e${20 + i} AXStaticText "Row ${i}" @10,${120 + i * 20} 100×18`))
  assert.equal(diffOutlines({ text: FORM }, { text: more }).replaced, undefined)
  assert.equal(diffOutlines({ text: FORM }, { text: more }).appeared.length, 9)
})

test('a page: lines are compared by what they say, counted, and never by where they are', () => {
  const before = text('h1 "Orders" 20,20 300x40', 'button "Delete" 20,80 60x24', 'button "Delete" 20,120 60x24', 'a "Next" 20,160 40x20', '… 3 more elements not listed; use query, role or exactName, or raise maxBytes')
  const after = text('h1 "Orders" 20,20 300x40', 'label "1 order deleted" 20,70 200x20', 'button "Delete" 20,110 60x24', 'a "Next" offscreen 20,900 40x20', '… 2 texts cut short')
  assert.deepEqual(diffOutlines({ text: before, page: true }, { text: after, page: true }), {
    appeared: ['label "1 order deleted" 20,70 200x20'],
    // One of the two buttons that say the same went. The closing lines of a read are no elements.
    gone: ['button "Delete"'],
  })
})

test('the first lines of an outline, for a window that opened', () => {
  assert.deepEqual(topLines({ text: FORM }, 2), ['e1 AXWindow "Notes" @0,0 800×600', 'e2 AXButton "Save" press @10,10 60×24'])
  assert.deepEqual(topLines({ text: 'button "Save" 10,10 60x24\na "Next" 20,160 40x20', page: true }, 1), ['button "Save" 10,10 60x24'])
})

const rows = (prefix: string, count: number, from = 1): string[] => Array.from({ length: count }, (_, i) => `e${from + i} AXStaticText "${prefix} ${i + 1}" @10,${10 + i * 20} 300×18`)

test('a block within its bytes is returned as it is', () => {
  const block: ChangedLines = { appeared: rows('New', 3), gone: [], updated: [], sinceMs: 2_000, lookedMs: 40 }
  assert.equal(fitChanged(block, 1024), block)
})

test('a block past its bytes keeps what fits, in order, says more, and is never larger than asked', () => {
  const block: ChangedLines = {
    appeared: rows('Appeared', 30), gone: rows('Gone', 30, 100).map(line => line.replace(/ @.*$/, '')), updated: rows('Updated', 30, 200),
    windows: [{ window: 41, title: 'Export', lines: rows('Export row', 5, 300) }, { window: 42, reason: 'policy_denied' }],
    focus: 'e3 AXTextField "Name"', sinceMs: 2_000, lookedMs: 40, timedOut: true,
  }
  for (const cap of [256, 512, 1024, 4096]) {
    const fitted = fitChanged(block, cap) as ChangedLines
    assert.ok(bytes(fitted) <= cap, `${bytes(fitted)} bytes under a limit of ${cap}`)
    assert.equal(fitted.more, true)
    // What is not a list is kept whatever the limit.
    assert.deepEqual([fitted.sinceMs, fitted.lookedMs, fitted.timedOut], [2_000, 40, true])
    // Each list is the start of the list it was cut from.
    for (const key of ['appeared', 'gone', 'updated'] as const) assert.deepEqual(fitted[key], block[key]!.slice(0, fitted[key]!.length))
  }
  // The windows that opened come first, by number and title, then the keyboard, then the lines that appeared.
  const small = fitChanged(block, 256) as ChangedLines
  assert.deepEqual(small.windows, [{ window: 41, title: 'Export' }, { window: 42, reason: 'policy_denied' }])
  assert.equal(small.focus, 'e3 AXTextField "Name"')
  // No line of 50 bytes fits beside them in 256. A list ends at the first line that does not fit, and the next list
  // is tried: the name of a line that went is shorter.
  assert.deepEqual([small.appeared, small.updated, small.gone], [[], [], ['e100 AXStaticText "Gone 1"']])
  const some = fitChanged(block, 512) as ChangedLines
  assert.ok(some.appeared!.length > 2 && some.appeared!.length < 30)
  assert.ok(some.updated!.length <= 1 && some.gone!.length <= 1)
  assert.deepEqual([some.windows, some.focus], [small.windows, small.focus])
  // With room for every list, the first lines of a window that opened are the last thing that is filled in.
  const wide = fitChanged(block, 4096) as ChangedLines
  assert.deepEqual([wide.appeared!.length, wide.updated!.length], [30, 30])
  assert.ok(wide.gone!.length < 30)
  assert.deepEqual(wide.windows, [{ window: 41, title: 'Export' }, { window: 42, reason: 'policy_denied' }])
  const all = fitChanged({ ...block, appeared: rows('Appeared', 31) }, 8192) as ChangedLines
  assert.equal(all.more, undefined)
  assert.deepEqual(all.windows![0], { window: 41, title: 'Export', lines: rows('Export row', 5, 300) })
  // Sixty bytes short of the whole: every list is whole, and the window's first lines are what gives.
  const less = { ...block, updated: [] }
  const nearly = fitChanged(less, bytes(less) - 60) as ChangedLines
  assert.deepEqual([nearly.appeared!.length, nearly.gone!.length, nearly.more], [30, 30, true])
  const opened = nearly.windows![0]!
  assert.ok('lines' in opened && opened.lines!.length > 0 && opened.lines!.length < 5)
})

test('a list that was not there is not put there, and a list ends at the first line that does not fit', () => {
  const long = `e2 AXStaticText "${'x'.repeat(400)}"`
  const fitted = fitChanged({ appeared: ['e1 AXButton "Go" press', long, 'e3 AXButton "Stop" press'], lookedMs: 12, replaced: true }, 256) as ChangedLines
  assert.deepEqual(fitted, { appeared: ['e1 AXButton "Go" press'], lookedMs: 12, more: true, replaced: true })
})

test('why there is no block is held to the same bytes, with its code whole', () => {
  const block: Changed = { error: { code: 'approval_unavailable', message: `a read of "${'Window '.repeat(80)}" needs approval, and nobody is asked` } }
  const fitted = fitChanged(block, 256)
  assert.ok('error' in fitted && bytes(fitted) <= 256 && bytes(fitted) > 200)
  assert.equal(fitted.error.code, 'approval_unavailable')
  assert.ok(fitted.error.message.endsWith('…') && block.error.message.startsWith(fitted.error.message.slice(0, -1)))
  assert.equal(fitChanged(block, 4096), block)
})
