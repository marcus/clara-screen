import { isDeepStrictEqual } from 'node:util'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import expected from './expected.json' with { type: 'json' }

const panels = {
  home: 'Across the sound Search for Wisp or Saffron to see daily sailings.',
  expanded: 'To Wisp Quay June 28, 2030 · Lumen Pier 08:10 → 09:05 M2 · Via Mossbell Details Choose › 08:40 → 09:15 H7 · Direct Details Choose › Direct · 35 min · Upper deck 10:10 → 11:05 M4 · Via Mossbell Details Choose ›',
  direct: 'To Wisp Quay June 28, 2030 · Lumen Pier Service H7 08:40 to 09:15 · Direct All sailings',
  late: 'To Saffron Reach June 29, 2030 · Lumen Pier Service M4 10:10 to 11:05 · Via Mossbell All sailings'
}

function observed(snapshot) {
  if (!Number.isFinite(snapshot?.epoch)) return false
  const { title, hash, query, closed, form, selection, days, panel, expanded, error, events } = snapshot
  return [title, hash, form?.port, form?.date, error].every(v => typeof v === 'string') &&
    (query === null || typeof query === 'string') && typeof closed === 'boolean' &&
    [selection, days, panel, expanded].every(v => Array.isArray(v) && v.every(t => typeof t === 'string')) &&
    Array.isArray(events) && events.every(event => Array.isArray(event) && typeof event[0] === 'string')
}

export function verify(id, evidence) {
  const { before, after } = evidence ?? {}
  if (!Object.hasOwn(expected, id) || !observed(before) || !observed(after)) return { status: 'invalid' }
  const { query, port, date, view, events } = expected[id]
  if (before.epoch !== after.epoch || before.title !== 'Skerry Loop | Timetable' ||
      !isDeepStrictEqual(before.events, events.slice(0, 1)) || before.hash !== events[0][1]) return { status: 'invalid' }
  const want = {
    title: 'Skerry Loop | Timetable',
    hash: events.filter(([kind]) => kind === 'route').at(-1)[1],
    query, closed: true, form: { port, date },
    selection: [port ? 'Selected · ' + port : ''],
    days: date ? [date.slice(-2)] : [],
    panel: [panels[view]],
    expanded: view === 'expanded' ? ['Details'] : [],
    error: '', events
  }
  const mismatches = Object.keys(want).filter(key => !isDeepStrictEqual(after[key], want[key]))
  return { status: mismatches.length ? 'fail' : 'pass', mismatches }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let result
  try {
    result = verify(process.argv[2], JSON.parse(readFileSync(0, 'utf8')))
  } catch {
    result = { status: 'invalid' }
  }
  console.log(JSON.stringify(result))
  process.exitCode = { pass: 0, fail: 1, invalid: 2 }[result.status]
}
