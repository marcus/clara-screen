/**
 * A cursor colour for a caller that names none. Agents sharing a screen are told apart by the colour of their
 * cursor, action pill and window outline, so every caller gets one, and the same one each time.
 *
 * The colours are twelve hues at one relative luminance, about 0.165. That is dark enough for the pill's white
 * text (4.5:1 or better) and light enough for an outline round a dark window (3:1 or better against #1e1e1e).
 * It leaves hue as the only difference, so the hues are spread until no two colours are close (0.07 or more apart
 * in OKLab). A test measures all three. Twelve is about what fits at one luminance. Two callers land on the same
 * colour once in twelve, and a host that minds gives each its own.
 */
export const CALLER_COLOURS: readonly string[] = Object.freeze([
  '#cf2f6f', '#d53132', '#b75500', '#936a00', '#667900', '#0d8400',
  '#008161', '#007c8e', '#0076bd', '#5063e8', '#8f50d7', '#b83dac',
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
