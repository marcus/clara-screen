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

test('a caller keeps one colour: the same id gives the same one, and ids that differ by a digit scatter', () => {
  assert.equal(callerColour('claude-code'), callerColour('claude-code'))
  assert.ok(CALLER_COLOURS.includes(callerColour('claude-code')))
  assert.equal(CALLER_COLOURS.length, 12)
  for (const colour of CALLER_COLOURS) assert.match(colour, /^#[0-9a-f]{6}$/)
  // The clients the MCP guide names are told apart.
  assert.equal(new Set(['claude-code', 'codex', 'cursor', 'mcp-client'].map(callerColour)).size, 4)
  // Every colour is used, and none much more than its share.
  const counts = new Map<string, number>()
  for (let i = 0; i < 240; i++) { const colour = callerColour(`agent-${i}`); counts.set(colour, (counts.get(colour) ?? 0) + 1) }
  assert.equal(counts.size, 12)
  assert.ok(Math.max(...counts.values()) <= 40, `the commonest colour came up ${Math.max(...counts.values())} times in 240, where 20 is its share`)
  // An MCP caller's id ends in its process id: neighbouring processes do not walk the list in step.
  const run = Array.from({ length: 12 }, (_, i) => callerColour(`mcp-client-${4000 + i}`))
  assert.ok(new Set(run).size >= 6, run.join(' '))
  assert.equal(callerColour(''), callerColour(''))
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
