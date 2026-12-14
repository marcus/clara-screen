/**
 * A cursor colour for a caller that names none. Agents sharing a screen are told apart by the colour of their
 * cursor, action pill and window outline, so every caller gets one, and the same one each time.
 *
 * Each colour is dark enough for the pill's white text (4.5:1 or better) and light enough for an outline round a
 * dark window (3:1 or better against #1e1e1e). That leaves a narrow band of lightness, so the twelve differ mostly
 * by hue, spread until no two are close (0.07 or more apart in OKLab). Hue alone is little to a red-green
 * colour-blind eye, so three of them also differ in how vivid or how light they are: a brick where an orange would
 * be, a moss for an olive, an indigo a shade lighter. To that eye no two are closer than 0.025, and only ochre has
 * neighbours inside 0.035 (green and red). A blue-yellow colour-blind eye, far rarer, is not helped: it sees the
 * five from green to indigo as much the same. Twelve is about what fits in the band.
 *
 * The list is in the order a number at the end of an id steps through it (see callerColour), not by hue: the
 * order whose neighbours are furthest apart to a normal and a red-green colour-blind eye, then whose neighbours but
 * one are, then but two. So callers numbered in a row are easy to tell apart: any two in a row are 0.09 or more
 * apart to the colour-blind eye (0.18 to a normal one), any three 0.055, any four 0.039. A test measures all of it.
 */
export const CALLER_COLOURS: readonly string[] = Object.freeze([
  '#cf2f6f', '#936a00', '#007c8e', '#a35754', '#8f50d7', '#0d8400',
  '#b83dac', '#008161', '#d53132', '#0076bd', '#5d703d', '#5468ed',
])

/**
 * `#rrggbb` in lower case for a hex colour as people write it (`#2F6FD0`, `2f6fd0`, `#36c`). Undefined for anything
 * else: the helper draws a colour it cannot read in pink, without a word.
 */
export function hexColour(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const hex = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim())?.[1]?.toLowerCase()
  if (!hex) return undefined
  return `#${hex.length === 3 ? [...hex].map(digit => digit + digit).join('') : hex}`
}

// Where the hash of a name starts. Not FNV-1a's own value but one found by trying them in turn: from here the twelve
// client names in the test get twelve different colours, and the four the app's setup writes get four that are far
// apart to every eye. A name outside the twelve gets no such favour. Change the list, its order or the hash and
// the value has to be found again: the test says so, and holds the search that found this one (it is skipped
// unless asked for: `CALLER_COLOUR_SEARCH=1 node --test packages/core/test/caller-colour.test.ts`).
const START = 0x81866ebf

/**
 * The colour a caller gets when it names none: one of CALLER_COLOURS, fixed by its id.
 *
 * Agents sharing a screen are usually numbered, so a number at the end of an id steps through the list from where
 * the rest of the id lands: `agent-4`, `agent-5` and `agent-6` are three colours. So are `worker` and `worker-2`:
 * an id with no number is its own number 0, and one `-`, `_`, `.` or space before the number goes with it. Twelve
 * numbers in a row are twelve colours, and twelve apart is the same colour again. Ids that differ in anything else
 * are a hash apart: two of them get the same colour one time in twelve, and a host that minds gives each its own.
 */
export function callerColour(id: string): string {
  const digit = (at: number): boolean => id.charCodeAt(at) >= 48 && id.charCodeAt(at) <= 57
  let end = id.length
  while (end > 0 && digit(end - 1)) end--
  // The number is as long as the id makes it, so only its remainder is kept as it is read.
  let step = 0
  for (let at = end; at < id.length; at++) step = (step * 10 + id.charCodeAt(at) - 48) % CALLER_COLOURS.length
  if (end < id.length && end > 0 && '-_. '.includes(id[end - 1]!)) end--
  // FNV-1a over the UTF-8 bytes of the rest, then a final mix, so names close in spelling are not close in the list.
  let hash = START
  for (const byte of new TextEncoder().encode(id.slice(0, end))) hash = Math.imul(hash ^ byte, 0x01000193)
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x85ebca6b)
  hash ^= hash >>> 13
  hash = Math.imul(hash, 0xc2b2ae35)
  hash ^= hash >>> 16
  return CALLER_COLOURS[((hash >>> 0) + step) % CALLER_COLOURS.length]!
}
