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
 * five from green to indigo as much the same. A test measures all of it. Twelve is about what fits in the band.
 * Two callers land on the same colour once in twelve, and a host that minds gives each its own.
 */
export const CALLER_COLOURS: readonly string[] = Object.freeze([
  '#cf2f6f', '#d53132', '#a35754', '#936a00', '#5d703d', '#0d8400',
  '#008161', '#007c8e', '#0076bd', '#5468ed', '#8f50d7', '#b83dac',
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

/** The colour a caller gets when it names none: one of CALLER_COLOURS, fixed by its id. */
export function callerColour(id: string): string {
  // FNV-1a over the id's UTF-8 bytes, then a final mix, so ids that differ in a last digit (a process id) scatter.
  let hash = 0x811c9dc5
  for (const byte of new TextEncoder().encode(id)) hash = Math.imul(hash ^ byte, 0x01000193)
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x85ebca6b)
  hash ^= hash >>> 13
  hash = Math.imul(hash, 0xc2b2ae35)
  hash ^= hash >>> 16
  return CALLER_COLOURS[(hash >>> 0) % CALLER_COLOURS.length]!
}
