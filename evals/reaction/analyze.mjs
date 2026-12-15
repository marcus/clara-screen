#!/usr/bin/env node
// Reads logs of the reaction board (index.html beside this file) and says what each run came to.
//
//   node evals/reaction/analyze.mjs run.json [more.json ...] [--json]
//
// One line a run: clicks a minute, the reaction times of its hits (median, 95th percentile, mean), and its miss
// and false-start rates. Then one line for the runs of one rendering, mode and runner taken together, which says
// whether they are enough for a row of results. README.md says what each number is.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** The format of the log this reads: `version` in a log of index.html. */
export const LOG_VERSION = 1
/** What a row of results rests on: this many complete runs where the mode is serial, this many hits where it is random. */
export const ROW_SERIAL_RUNS = 5
export const ROW_RANDOM_HITS = 200
/** What a press came to, where it counts as a press of the run. Every other verdict is written down and not counted. */
const COUNTED = new Set(['hit', 'miss', 'false_start'])

const refuse = why => { throw new Error(`not a log of the reaction board: ${why}`) }
const isObject = v => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The middle of numbers in rising order: the mean of the two middle ones where their count is even. */
export function median(sorted) {
  if (!sorted.length) return null
  const half = sorted.length >> 1
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2
}

/** The 95th percentile of numbers in rising order by nearest rank: the smallest of them that at least 95 in 100 of them do not exceed. */
export function p95(sorted) {
  return sorted.length ? sorted[Math.ceil(sorted.length * 95 / 100) - 1] : null
}

/** The reaction times of hits, in milliseconds, as their count, median, 95th percentile and mean. */
export function spread(times) {
  const sorted = [...times].sort((a, b) => a - b)
  return {
    n: sorted.length, medianMs: median(sorted), p95Ms: p95(sorted),
    meanMs: sorted.length ? sorted.reduce((sum, t) => sum + t, 0) / sorted.length : null,
  }
}

const rate = (part, whole) => whole > 0 ? part / whole : null

/**
 * What one run came to. A press is a `pointerdown`, or a `click` that came alone; the page has said of each what
 * it was (`verdict`), and that is taken as it stands. A hit's reaction time runs from the frame that lit its
 * target to the press.
 */
export function analyze(log) {
  if (!isObject(log) || log.page !== 'reaction') refuse('no `page: "reaction"`')
  if (log.version !== LOG_VERSION) refuse(`version ${JSON.stringify(log.version)}, and this reads version ${LOG_VERSION}`)
  const { config, events } = log
  if (!isObject(config) || !Array.isArray(events)) refuse('no config or no events')
  const lit = new Map()
  const reactionsMs = []
  let hits = 0, misses = 0, falseStarts = 0, untrusted = 0, hidden = 0, blurs = 0
  for (const event of events) {
    if (!isObject(event) || typeof event.type !== 'string' || typeof event.t !== 'number') refuse('an event without a type or a time')
    if (event.type === 'target') lit.set(event.n, event.t)
    else if (event.type === 'visibility') hidden += event.state === 'hidden' ? 1 : 0
    else if (event.type === 'blur') blurs += 1
    if ((event.type !== 'pointerdown' && event.type !== 'click') || !COUNTED.has(event.verdict)) continue
    if (event.trusted === false) untrusted += 1
    if (event.verdict === 'miss') misses += 1
    else if (event.verdict === 'false_start') falseStarts += 1
    else {
      const on = lit.get(event.n)
      if (on === undefined || event.t < on) refuse(`a hit on target ${JSON.stringify(event.n)} that was not lit before it`)
      hits += 1
      reactionsMs.push(event.t - on)
    }
  }
  const counts = log.counts
  if (!isObject(counts) || counts.hits !== hits || counts.misses !== misses || counts.falseStarts !== falseStarts) {
    refuse('its counts are not those of its events')
  }
  const ranMs = typeof log.startedAt === 'number' && typeof log.endedAt === 'number' ? Math.max(0, log.endedAt - log.startedAt) : 0
  const start = events.find(event => event.type === 'start')
  return {
    render: config.render, mode: config.mode, seed: config.seed,
    /** What was in the loop, in the runner's own word. */
    by: typeof config.by === 'string' && config.by !== '' ? config.by : 'unlabelled',
    /** False for a run that was stopped before its time: its rate is over the time it did run. */
    complete: log.complete === true,
    seconds: ranMs / 1000,
    targets: lit.size, hits, misses, falseStarts,
    clicksPerMinute: ranMs > 0 ? hits * 60000 / ranMs : 0,
    reaction: spread(reactionsMs),
    /** Misses among the presses that came while a target was lit. */
    missRate: rate(misses, hits + misses),
    /** Presses that came while nothing was lit, among all presses of the run. */
    falseStartRate: rate(falseStarts, hits + misses + falseStarts),
    /** Presses that were events made by a script in the page, and not input the browser was given. */
    untrusted,
    /** Frames the page painted a second of the run, and its longest wait for one. */
    framesPerSecond: isObject(log.frames) && ranMs > 0 ? log.frames.count * 1000 / ranMs : null,
    longestFrameMs: isObject(log.frames) ? log.frames.longestMs : null,
    /** Whether the page was in view and had the keyboard as the run began, and how often it lost either. */
    visibleAtStart: start ? start.visibility === 'visible' : null, focusedAtStart: start ? start.focused === true : null,
    hidden, blurs,
    reactionsMs,
  }
}

/** Whether the page was out of view as the run began or at some time during it: a page that is not painted lights nothing. */
const unseen = run => run.visibleAtStart === false || run.hidden > 0

/**
 * Runs taken together, and only runs of one rendering, one mode and one runner: each run's rate, the reaction times
 * and rates of them all, and whether they are enough for a row of results.
 */
export function pool(runs) {
  const groups = new Map()
  for (const run of runs) {
    const key = JSON.stringify([run.render, run.mode, run.by])
    groups.set(key, [...(groups.get(key) ?? []), run])
  }
  return [...groups.values()].map(group => {
    const sum = pick => group.reduce((total, run) => total + pick(run), 0)
    const hits = sum(r => r.hits), misses = sum(r => r.misses), falseStarts = sum(r => r.falseStarts)
    const { render, mode, by } = group[0]
    const row = mode === 'random'
      ? { has: hits, wants: ROW_RANDOM_HITS, of: 'hits' }
      : { has: group.filter(r => r.complete).length, wants: ROW_SERIAL_RUNS, of: 'complete runs' }
    return {
      render, mode, by, runs: group.length, seeds: group.map(r => r.seed),
      hits, misses, falseStarts, untrusted: sum(r => r.untrusted),
      unseen: group.filter(unseen).length,
      clicksPerMinute: group.map(r => r.clicksPerMinute),
      reaction: spread(group.flatMap(r => r.reactionsMs)),
      missRate: rate(misses, hits + misses),
      falseStartRate: rate(falseStarts, hits + misses + falseStarts),
      row: { ...row, enough: row.has >= row.wants },
    }
  })
}

const ms = n => n === null ? 'none' : `${n.toFixed(1)} ms`
const share = n => n === null ? 'none' : `${(n * 100).toFixed(1)}%`
const who = run => `${run.render} ${run.mode} by ${run.by}`
const reactionWords = r => `reaction median ${ms(r.medianMs)}, p95 ${ms(r.p95Ms)}, mean ${ms(r.meanMs)} over ${r.n} hits`
const rates = run => `misses ${share(run.missRate)}, false starts ${share(run.falseStartRate)}`
const made = n => n > 0 ? `; ${n} of the presses were events made by a script in the page` : ''

/** One run in a line of words. */
export function line(run) {
  return `${who(run)}, seed ${run.seed}: ${run.clicksPerMinute.toFixed(1)} clicks a minute (${run.hits} hits in ${run.seconds.toFixed(1)} s`
    + `${run.complete ? '' : ', stopped before its time'}), ${reactionWords(run.reaction)}, ${rates(run)}${made(run.untrusted)}`
    + (unseen(run) ? '; the page was out of view for some of the run' : '')
}

/** The runs of one rendering, mode and runner in a line of words. */
export function pooledLine(group) {
  const row = group.row.enough
    ? `enough for a row (${group.row.has} ${group.row.of}, and ${group.row.wants} make one)`
    : `not yet a row: ${group.row.has} of ${group.row.wants} ${group.row.of}`
  return `${who(group)}, ${group.runs === 1 ? 'its one run' : `${group.runs} runs together`}: clicks a minute ${group.clicksPerMinute.map(n => n.toFixed(1)).join(', ')}; `
    + `${reactionWords(group.reaction)}, ${rates(group)}${made(group.untrusted)}`
    + (group.unseen > 0 ? `; the page was out of view for some of ${group.unseen === 1 ? 'one run' : `${group.unseen} runs`}` : '')
    + `; ${row}`
}

function main(args) {
  const asJson = args.includes('--json')
  const files = args.filter(a => a !== '--json')
  if (!files.length || files.some(f => f.startsWith('--'))) {
    console.error('usage: node evals/reaction/analyze.mjs run.json [more.json ...] [--json]')
    return 2
  }
  const runs = []
  for (const file of files) {
    try {
      runs.push({ file, ...analyze(JSON.parse(readFileSync(file, 'utf8'))) })
    } catch (error) {
      console.error(`${file}: ${error.message}`)
      return 1
    }
  }
  const pooled = pool(runs)
  if (asJson) console.log(JSON.stringify({ runs, pooled }))
  else for (const text of [...runs.map(line), ...pooled.map(pooledLine)]) console.log(text)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
