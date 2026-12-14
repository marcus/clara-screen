import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CALLER_COLOURS, callerColour, hexColour } from '../src/index.ts'

// What the overlay needs of a colour, measured the way WCAG and OKLab define it.
const channel = (c: number): number => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
const linear = (hex: string): [number, number, number] => [1, 3, 5].map(i => channel(parseInt(hex.slice(i, i + 2), 16) / 255)) as [number, number, number]
const luminance = (hex: string): number => { const [r, g, b] = linear(hex); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
const contrast = (a: string, b: string): number => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]; return (hi + 0.05) / (lo + 0.05) }
// How an eye sees a colour, in OKLab. The colour-blind ones are simulated as Machado, Oliveira and Fernandes (2009)
// give them at full severity, in linear RGB: protan and deutan are the red-green kinds, about one man in twelve.
const EYES: Record<string, readonly (readonly [number, number, number])[]> = {
  normal: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
  tritan: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.303900]],
}
function oklab(hex: string, eye = 'normal'): [number, number, number] {
  const rgb = linear(hex)
  const [r, g, b] = EYES[eye]!.map(row => Math.min(1, Math.max(0, row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2]))) as [number, number, number]
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]
}
const apart = (a: string, b: string, eye = 'normal'): number => Math.hypot(...oklab(a, eye).map((v, i) => v - oklab(b, eye)[i]!))

// The least two colours are apart to a normal and to a red-green colour-blind eye.
const told = (a: string, b: string): number => Math.min(apart(a, b), apart(a, b, 'protan'), apart(a, b, 'deutan'))

// The names a host is likeliest to give a client. The first four are the ones the app's setup writes.
const SETUP = ['claude-code', 'codex', 'cursor', 'mcp-client']
const CLIENTS = [...SETUP, 'aider', 'zed', 'gemini', 'opencode', 'goose', 'windsurf', 'cline', 'copilot']

test('a caller keeps one colour, and ids that differ by the number at their end get different ones', () => {
  assert.equal(new Set(CALLER_COLOURS).size, 12)
  for (const colour of CALLER_COLOURS) assert.match(colour, /^#[0-9a-f]{6}$/)
  for (const id of ['claude-code', 'agent-4', 'mcp-proof-40123', '', '7', '-7', 'büro-2', 'agent-']) {
    assert.equal(callerColour(id), callerColour(id), id)
    assert.ok(CALLER_COLOURS.includes(callerColour(id)), id)
  }
  // Agents sharing a screen are usually numbered. Twelve numbers in a row are twelve colours, wherever the row starts
  // and however the number is joined on: a server that was given no name ends in its process number.
  assert.equal(new Set(['agent-4', 'agent-5', 'agent-6'].map(callerColour)).size, 3)
  for (const [stem, from] of [['agent-', 0], ['agent-', 4], ['worker_', 95], ['agent', 1], ['v1.', 8], ['run ', 2026], ['', 0], ['mcp-proof-', 40123]] as const) {
    const run = Array.from({ length: 12 }, (_, i) => callerColour(`${stem}${from + i}`))
    assert.equal(new Set(run).size, 12, `${stem}${from} and the eleven after it: ${run.join(' ')}`)
  }
  // An id with no number is its own number 0, so the second session of a client is told from the first.
  assert.equal(new Set(['claude-code', 'claude-code-2', 'claude-code-3'].map(callerColour)).size, 3)
  assert.equal(new Set(['worker', 'worker-1', 'worker_2', 'worker.3', 'worker 4', 'worker5'].map(callerColour)).size, 6)
  assert.equal(callerColour('worker'), callerColour('worker-0'))
  // Twelve apart is the same colour again. The number is as long as it likes, and zeros before it change nothing.
  assert.equal(callerColour('agent-1'), callerColour('agent-13'))
  assert.equal(callerColour('agent-7'), callerColour('agent-007'))
  assert.equal(callerColour(`agent-${'9'.repeat(400)}`), callerColour('agent-3'))
  // Only a number at the end counts, and only the digits 0 to 9. One in the middle is part of the name: a row of
  // them is spread like any other names, not stepped.
  assert.ok(new Set(Array.from({ length: 12 }, (_, i) => callerColour(`agent-${i}-review`))).size < 12)
  assert.notEqual(callerColour('agent-\u0664'), callerColour('agent-4'))
})

test('numbers in a row get colours that are far apart, to a red-green colour-blind eye too', () => {
  for (const [i, colour] of CALLER_COLOURS.entries()) {
    const after = (steps: number): string => CALLER_COLOURS[(i + steps) % CALLER_COLOURS.length]!
    const say = (steps: number): string => `${colour} and ${after(steps)}, ${steps} apart in the list: ${apart(colour, after(steps)).toFixed(3)}, colour-blind ${told(colour, after(steps)).toFixed(3)}`
    // Any two in a row, any three, any four.
    assert.ok(apart(colour, after(1)) >= 0.18 && told(colour, after(1)) >= 0.09, say(1))
    assert.ok(apart(colour, after(2)) >= 0.09 && told(colour, after(2)) >= 0.055, say(2))
    assert.ok(told(colour, after(3)) >= 0.039, say(3))
  }
})

test('names that share nothing are spread over the twelve, and the likeliest client names do not share one', () => {
  // Every colour is used, and none much more than its share.
  const counts = new Map<string, number>()
  for (let i = 0; i < 240; i++) { const colour = callerColour(`agent-${i}-review`); counts.set(colour, (counts.get(colour) ?? 0) + 1) }
  assert.equal(counts.size, 12)
  assert.ok(Math.max(...counts.values()) <= 40, `the commonest colour came up ${Math.max(...counts.values())} times in 240, where 20 is its share`)
  // Twelve names is as many as twelve colours hold apart. Where the hash starts was chosen for these.
  assert.equal(new Set(CLIENTS.map(callerColour)).size, 12, CLIENTS.map(id => `${id} ${callerColour(id)}`).join(', '))
  // The four the setup writes are purple, pink, teal and ochre. Pinned: a change here changes a colour people know
  // their agent by. They are far apart to every eye, the blue-yellow colour-blind one too.
  assert.deepEqual(SETUP.map(callerColour), ['#8f50d7', '#cf2f6f', '#007c8e', '#936a00'])
  for (const [i, a] of SETUP.entries()) for (const b of SETUP.slice(i + 1)) for (const eye of Object.keys(EYES)) {
    assert.ok(apart(callerColour(a), callerColour(b), eye) >= 0.08, `${a} and ${b} are ${apart(callerColour(a), callerColour(b), eye).toFixed(3)} apart to a ${eye} eye`)
  }
})

test('each colour reads on a light and on a dark screen, and no two are close, to a red-green colour-blind eye either', () => {
  for (const colour of CALLER_COLOURS) {
    // The pill sets white text on it, and the outline is drawn round light and dark windows alike.
    assert.ok(contrast(colour, '#ffffff') >= 4.5, `${colour} against white: ${contrast(colour, '#ffffff').toFixed(2)}`)
    assert.ok(contrast(colour, '#1e1e1e') >= 3, `${colour} against a dark window: ${contrast(colour, '#1e1e1e').toFixed(2)}`)
  }
  const pairs = CALLER_COLOURS.flatMap((a, i) => CALLER_COLOURS.slice(i + 1).map(b => [a, b] as const))
  assert.equal(pairs.length, 66)
  for (const [a, b] of pairs) assert.ok(apart(a, b) >= 0.07, `${a} and ${b} are ${apart(a, b).toFixed(3)} apart`)
  // Both limits leave a narrow band of lightness, so most of the difference is hue, and a red-green colour-blind eye
  // loses much of that. Half the distance is asked there. Ochre keeps two neighbours inside it (green at 0.027 and
  // red at 0.032, to a deutan eye): no closer than that, and no third pair.
  const close = (eye: string): string[] => pairs.filter(([a, b]) => apart(a, b, eye) < 0.035).map(([a, b]) => `${a} and ${b} are ${apart(a, b, eye).toFixed(3)} apart to a ${eye} eye`)
  assert.deepEqual(close('protan'), [])
  assert.ok(close('deutan').length <= 2, close('deutan').join(', '))
  for (const eye of ['protan', 'deutan']) for (const [a, b] of pairs) assert.ok(apart(a, b, eye) >= 0.025, `${a} and ${b} are ${apart(a, b, eye).toFixed(3)} apart to a ${eye} eye`)
  // Not held to a limit: the rare blue-yellow kind, which sees green, jade, teal, blue and indigo as much the same.
  assert.ok(pairs.filter(([a, b]) => apart(a, b, 'tritan') < 0.035).length <= 6)
})

test('a colour is read as people write it, and anything else is not a colour', () => {
  assert.deepEqual(['#2F6FD0', '2f6fd0', '#36c', '36C', '  #36c  '].map(hexColour), ['#2f6fd0', '#2f6fd0', '#3366cc', '#3366cc', '#3366cc'])
  for (const value of ['blue', '#12345', '#1234567', '#12', '#gggggg', '', '#', 'rgb(1,2,3)', 7, null, undefined, ['#36c']]) assert.equal(hexColour(value), undefined, String(value))
})
