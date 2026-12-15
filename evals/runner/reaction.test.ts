// The reaction board (evals/reaction): the script that reads its logs, on logs written by hand, and the page itself in
// a headless browser, on runs that a script presses through.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CdpPage, findChrome } from './drivers/cdp-dom.ts';

const FOLDER = fileURLToPath(new URL('../reaction/', import.meta.url));
const ANALYZE = join(FOLDER, 'analyze.mjs');
const PAGE = pathToFileURL(join(FOLDER, 'index.html')).href;

interface Spread {
  n: number;
  medianMs: number | null;
  p95Ms: number | null;
  meanMs: number | null;
}
interface Run {
  render: string;
  mode: string;
  seed: number;
  by: string;
  complete: boolean;
  seconds: number;
  targets: number;
  hits: number;
  misses: number;
  falseStarts: number;
  clicksPerMinute: number;
  reaction: Spread;
  missRate: number | null;
  falseStartRate: number | null;
  untrusted: number;
  framesPerSecond: number | null;
  longestFrameMs: number | null;
  visibleAtStart: boolean | null;
  focusedAtStart: boolean | null;
  hidden: number;
  blurs: number;
  reactionsMs: number[];
}
interface Group {
  render: string;
  mode: string;
  by: string;
  runs: number;
  seeds: number[];
  hits: number;
  misses: number;
  falseStarts: number;
  untrusted: number;
  unseen: number;
  clicksPerMinute: number[];
  reaction: Spread;
  missRate: number | null;
  falseStartRate: number | null;
  row: { has: number; wants: number; of: string; enough: boolean };
}
/** What analyze.mjs gives. It is plain JavaScript, so it is loaded by its path and read through this. */
interface Analyzer {
  LOG_VERSION: number;
  ROW_SERIAL_RUNS: number;
  ROW_RANDOM_HITS: number;
  median(sorted: number[]): number | null;
  p95(sorted: number[]): number | null;
  spread(times: number[]): Spread;
  analyze(log: unknown): Run;
  pool(runs: Run[]): Group[];
  line(run: Run): string;
  pooledLine(group: Group): string;
}
const analyzer = (await import(pathToFileURL(ANALYZE).href)) as Analyzer;

// ---- logs written by hand

interface LogEvent {
  type: string;
  t: number;
  [key: string]: unknown;
}
const CONFIG = { seed: 1, render: 'dom', mode: 'serial', seconds: 60, by: 'test', size: 16, cell: 40, blankMs: [500, 1500] };
/** A log as the page writes one, around these events: a whole run of 60 s whose counts are those of the events. */
function logOf(events: LogEvent[], over: Record<string, unknown> = {}, config: Record<string, unknown> = {}): Record<string, unknown> {
  const count = (verdict: string) => events.filter(e => (e.type === 'pointerdown' || e.type === 'click') && e.verdict === verdict).length;
  return {
    page: 'reaction',
    version: 1,
    config: { ...CONFIG, ...config },
    startedAt: 1000,
    endedAt: 61000,
    complete: true,
    counts: { targets: events.filter(e => e.type === 'target').length, hits: count('hit'), misses: count('miss'), falseStarts: count('false_start') },
    frames: { count: 3600, longestMs: 16.7, perSecond: [] },
    events,
    ...over,
  };
}
const target = (n: number, t: number): LogEvent => ({ type: 'target', t, frame: 0, n, cell: n });
const press = (t: number, verdict: string, n?: number, type = 'pointerdown'): LogEvent => ({ type, t, frame: 0, x: 0, y: 0, cell: 0, trusted: true, verdict, ...(n === undefined ? {} : { n }) });
/** A run of so many hits, each 250 ms after its target. */
function runOf(hits: number, config: Record<string, unknown> = {}, over: Record<string, unknown> = {}): Record<string, unknown> {
  const events: LogEvent[] = [];
  for (let n = 0; n < hits; n++) events.push(target(n, 1000 + n * 300), press(1250 + n * 300, 'hit', n));
  return logOf(events, over, config);
}

test('the middle and the 95th percentile of reaction times', () => {
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  assert.deepEqual([analyzer.median([]), analyzer.median([7]), analyzer.median([1, 2, 3]), analyzer.median([1, 2, 3, 10])], [null, 7, 2, 2.5]);
  // By nearest rank: the smallest value that at least 95 in 100 of them do not exceed.
  assert.deepEqual(
    [analyzer.p95([]), analyzer.p95([7]), analyzer.p95(upTo(20)), analyzer.p95(upTo(21)), analyzer.p95(upTo(100)), analyzer.p95(upTo(101))],
    [null, 7, 19, 20, 95, 96],
  );
  // Times come in the order of the run, not in rising order.
  assert.deepEqual(analyzer.spread([1000, 100, 300, 200]), { n: 4, medianMs: 250, p95Ms: 1000, meanMs: 400 });
  assert.deepEqual(analyzer.spread([]), { n: 0, medianMs: null, p95Ms: null, meanMs: null });
});

test('a run comes to its clicks a minute, the reaction times of its hits and its two rates', () => {
  const log = logOf([
    { type: 'pointerdown', t: 900, verdict: 'idle' },
    { type: 'pointerdown', t: 950, verdict: 'control' },
    { type: 'click', t: 960, verdict: 'paired' },
    { type: 'start', t: 960, visibility: 'visible', focused: true },
    press(980, 'false_start'),
    { type: 'click', t: 985, verdict: 'paired' },
    target(0, 1000),
    press(1100, 'hit', 0),
    { type: 'click', t: 1150, verdict: 'paired' },
    target(1, 2000),
    press(2050, 'miss'),
    press(2200, 'hit', 1),
    target(2, 3000),
    { type: 'pointerdown', t: 3100, verdict: 'other_button' },
    // A click that came alone is a press.
    press(3300, 'hit', 2, 'click'),
    target(3, 4000),
    press(5000, 'hit', 3),
    target(4, 5010),
    { type: 'end', t: 61000, why: 'time' },
  ]);
  const run = analyzer.analyze(log);
  assert.deepEqual(run, {
    render: 'dom',
    mode: 'serial',
    seed: 1,
    by: 'test',
    complete: true,
    seconds: 60,
    targets: 5,
    hits: 4,
    misses: 1,
    falseStarts: 1,
    clicksPerMinute: 4,
    reaction: { n: 4, medianMs: 250, p95Ms: 1000, meanMs: 400 },
    missRate: 1 / 5,
    falseStartRate: 1 / 6,
    untrusted: 0,
    framesPerSecond: 60,
    longestFrameMs: 16.7,
    visibleAtStart: true,
    focusedAtStart: true,
    hidden: 0,
    blurs: 0,
    reactionsMs: [100, 200, 300, 1000],
  });
  assert.equal(
    analyzer.line(run),
    'dom serial by test, seed 1: 4.0 clicks a minute (4 hits in 60.0 s), reaction median 250.0 ms, p95 1000.0 ms, mean 400.0 ms over 4 hits, misses 20.0%, false starts 16.7%',
  );
  // A log that has no word for who ran it, or none that is a word, is unlabelled.
  const { by: _, ...unnamed } = CONFIG;
  assert.deepEqual([unnamed, { ...CONFIG, by: '' }, { ...CONFIG, by: 5 }].map(config => analyzer.analyze({ ...log, config }).by), ['unlabelled', 'unlabelled', 'unlabelled']);
});

test('a run with no hit, a run that was stopped, and one that was stopped before its first target', () => {
  const none = analyzer.analyze(logOf([{ type: 'start', t: 990, visibility: 'visible', focused: false }, target(0, 1000), { type: 'end', t: 61000, why: 'time' }]));
  assert.deepEqual([none.hits, none.clicksPerMinute, none.reaction, none.missRate, none.falseStartRate], [0, 0, { n: 0, medianMs: null, p95Ms: null, meanMs: null }, null, null]);
  assert.deepEqual([none.visibleAtStart, none.focusedAtStart], [true, false]);
  assert.match(analyzer.line(none), /: 0\.0 clicks a minute \(0 hits in 60\.0 s\), reaction median none, p95 none, mean none over 0 hits, misses none, false starts none$/);

  // Stopped after 30 of its 60 seconds: the rate is over the time it ran.
  const events = [target(0, 1000), press(1250, 'hit', 0), target(1, 1300), press(1550, 'hit', 1), { type: 'end', t: 31000, why: 'stopped' }];
  const stopped = analyzer.analyze(logOf(events, { endedAt: 31000, complete: false }));
  assert.deepEqual([stopped.complete, stopped.seconds, stopped.clicksPerMinute, stopped.framesPerSecond], [false, 30, 4, 120]);
  assert.match(analyzer.line(stopped), /: 4\.0 clicks a minute \(2 hits in 30\.0 s, stopped before its time\), /);
  // No word of how the run began: nothing is said of it.
  assert.deepEqual([stopped.visibleAtStart, stopped.focusedAtStart], [null, null]);
  assert.doesNotMatch(analyzer.line(stopped), /out of view/);

  // Stopped before its first target: it never began, so it has no rate.
  const never = analyzer.analyze(logOf([press(500, 'false_start'), { type: 'end', t: 600, why: 'stopped' }], { startedAt: null, endedAt: 600, complete: false }));
  assert.deepEqual([never.seconds, never.clicksPerMinute, never.framesPerSecond, never.falseStarts, never.falseStartRate, never.missRate], [0, 0, null, 1, 1, null]);
  // An end that is before the start is no time at all.
  assert.deepEqual([analyzer.analyze(logOf(events, { endedAt: 900, complete: false })).seconds], [0]);
  // A log that says nothing of its frames is read without them.
  const bare = analyzer.analyze(logOf(events, { frames: undefined }));
  assert.deepEqual([bare.framesPerSecond, bare.longestFrameMs, bare.hits], [null, null, 2]);
});

test('what is not a log of the page is refused, and so is a log that does not add up', () => {
  const good = () => logOf([target(0, 1000), press(1200, 'hit', 0)]);
  const refused = (log: unknown, why: string) => assert.throws(() => analyzer.analyze(log), { message: `not a log of the reaction board: ${why}` });
  assert.equal(analyzer.analyze(good()).hits, 1);
  for (const log of [null, [], 'reaction', { ...good(), page: 'board' }]) refused(log, 'no `page: "reaction"`');
  refused({ ...good(), version: 2 }, 'version 2, and this reads version 1');
  refused({ ...good(), version: undefined }, 'version undefined, and this reads version 1');
  refused({ ...good(), events: 'none' }, 'no config or no events');
  refused({ ...good(), config: null }, 'no config or no events');
  refused(logOf([{ type: 'target', n: 0 } as unknown as LogEvent]), 'an event without a type or a time');
  refused(logOf([{ t: 5 } as unknown as LogEvent]), 'an event without a type or a time');
  refused({ ...good(), events: [null] }, 'an event without a type or a time');
  // A hit names the target it was on, and that target was lit before it.
  refused(logOf([target(0, 1000), press(1200, 'hit', 1)]), 'a hit on target 1 that was not lit before it');
  refused(logOf([target(0, 1000), press(999, 'hit', 0)]), 'a hit on target 0 that was not lit before it');
  for (const counts of [{ hits: 2, misses: 0, falseStarts: 0 }, { hits: 1, misses: 1, falseStarts: 0 }, { hits: 1, misses: 0, falseStarts: 1 }]) {
    refused({ ...good(), counts: { targets: 1, ...counts } }, 'its counts are not those of its events');
  }
  refused({ ...good(), counts: undefined }, 'its counts are not those of its events');
  assert.equal(analyzer.LOG_VERSION, 1);
});

test('a run says where its presses were events made in the page, and where the page was out of view', () => {
  const made = analyzer.analyze(
    logOf([
      target(0, 1000),
      { ...press(1100, 'hit', 0, 'click'), trusted: false },
      target(1, 1200),
      { ...press(1300, 'miss'), trusted: false },
      press(1350, 'hit', 1),
      // Not a press of the run, whoever made it.
      { type: 'click', t: 1360, verdict: 'paired', trusted: false },
    ]),
  );
  assert.equal(made.untrusted, 2);
  assert.match(analyzer.line(made), /false starts 0\.0%; 2 of the presses were events made by a script in the page$/);

  const start: LogEvent = { type: 'start', t: 990, visibility: 'visible', focused: true };
  const away = analyzer.analyze(
    logOf([start, target(0, 1000), { type: 'blur', t: 1500 }, { type: 'visibility', t: 2000, state: 'hidden' }, { type: 'visibility', t: 9000, state: 'visible' }, { type: 'focus', t: 9100 }, { type: 'blur', t: 9500 }]),
  );
  assert.deepEqual([away.hidden, away.blurs, away.visibleAtStart], [1, 2, true]);
  assert.match(analyzer.line(away), /; the page was out of view for some of the run$/);
  const covered = analyzer.analyze(logOf([{ ...start, visibility: 'hidden', focused: false }, target(0, 1000)]));
  assert.deepEqual([covered.hidden, covered.visibleAtStart, covered.focusedAtStart], [0, false, false]);
  assert.match(analyzer.line(covered), /; the page was out of view for some of the run$/);

  const plain = analyzer.analyze(logOf([start, target(0, 1000), press(1100, 'hit', 0)]));
  assert.doesNotMatch(analyzer.line(plain), /script|out of view/);
  // Taken together, the runs say both for as many of them as it holds for.
  const together = analyzer.pool([made, away, covered, plain]);
  assert.deepEqual([together.length, together[0].untrusted, together[0].unseen], [1, 2, 2]);
  assert.match(analyzer.pooledLine(together[0]), /; 2 of the presses were events made by a script in the page; the page was out of view for some of 2 runs; not yet a row: /);
  assert.match(analyzer.pooledLine(analyzer.pool([away, plain])[0]), /false starts 0\.0%; the page was out of view for some of one run; not yet a row: /);
});

test('runs are taken together only where rendering, mode and runner are the same', () => {
  const a = analyzer.analyze(logOf([target(0, 1000), press(1100, 'hit', 0), target(1, 2000), press(2050, 'miss'), press(2300, 'hit', 1)]));
  const b = analyzer.analyze(logOf([target(0, 1000), press(1200, 'hit', 0), press(1250, 'false_start')], {}, { seed: 2 }));
  const canvas = analyzer.analyze(runOf(3, { render: 'canvas' }));
  const random = analyzer.analyze(runOf(3, { mode: 'random' }));
  const script = analyzer.analyze(runOf(3, { by: 'script' }));
  const groups = analyzer.pool([a, canvas, b, random, script]);
  assert.deepEqual(
    groups.map(g => [g.render, g.mode, g.by, g.runs]),
    [
      ['dom', 'serial', 'test', 2],
      ['canvas', 'serial', 'test', 1],
      ['dom', 'random', 'test', 1],
      ['dom', 'serial', 'script', 1],
    ],
  );
  const both = groups[0];
  assert.deepEqual([both.seeds, both.hits, both.misses, both.falseStarts, both.clicksPerMinute], [[1, 2], 3, 1, 1, [2, 1]]);
  // The reaction times of all their hits as one set, and the rates of all their presses.
  assert.deepEqual(both.reaction, { n: 3, medianMs: 200, p95Ms: 300, meanMs: 200 });
  assert.deepEqual([both.missRate, both.falseStartRate], [1 / 4, 1 / 5]);
});

test('runs are enough for a row by the complete runs of a serial row, and by the hits of a random one', () => {
  assert.deepEqual([analyzer.ROW_SERIAL_RUNS, analyzer.ROW_RANDOM_HITS], [5, 200]);
  const serial = (seed: number, complete = true) => analyzer.analyze(runOf(2, { seed }, complete ? {} : { complete: false, endedAt: 31000 }));
  const five = analyzer.pool([1, 2, 3, 4, 5].map(seed => serial(seed)));
  assert.deepEqual(five[0].row, { has: 5, wants: 5, of: 'complete runs', enough: true });
  assert.equal(
    analyzer.pooledLine(five[0]),
    'dom serial by test, 5 runs together: clicks a minute 2.0, 2.0, 2.0, 2.0, 2.0; reaction median 250.0 ms, p95 250.0 ms, mean 250.0 ms over 10 hits, misses 0.0%, false starts 0.0%; enough for a row (5 complete runs, and 5 make one)',
  );
  // A run that was stopped is in the numbers, and does not count towards the row.
  const four = analyzer.pool([serial(1), serial(2), serial(3), serial(4), serial(5, false)]);
  assert.deepEqual([four[0].row, four[0].runs, four[0].hits], [{ has: 4, wants: 5, of: 'complete runs', enough: false }, 5, 10]);
  assert.match(analyzer.pooledLine(four[0]), /^dom serial by test, 5 runs together: clicks a minute 2\.0, 2\.0, 2\.0, 2\.0, 4\.0; .*; not yet a row: 4 of 5 complete runs$/);

  const random = (hits: number, seed: number) => analyzer.analyze(runOf(hits, { mode: 'random', seed }));
  const enough = analyzer.pool([random(120, 1), random(80, 2)]);
  assert.deepEqual(enough[0].row, { has: 200, wants: 200, of: 'hits', enough: true });
  assert.match(analyzer.pooledLine(enough[0]), /; enough for a row \(200 hits, and 200 make one\)$/);
  const short = analyzer.pool([random(199, 1)]);
  assert.deepEqual(short[0].row, { has: 199, wants: 200, of: 'hits', enough: false });
  assert.match(analyzer.pooledLine(short[0]), /^dom random by test, its one run: clicks a minute 199\.0; .*; not yet a row: 199 of 200 hits$/);
});

test('the script reads files and prints a line a run, then a line for the runs that belong together', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reaction-logs-'));
  try {
    const [a, b, other] = [join(dir, 'a.json'), join(dir, 'b.json'), join(dir, 'other.json')];
    writeFileSync(a, JSON.stringify(runOf(2)));
    writeFileSync(b, JSON.stringify(runOf(3, { seed: 2 })));
    writeFileSync(other, JSON.stringify({ page: 'board' }));
    const script = (...args: string[]) => spawnSync(process.execPath, [ANALYZE, ...args], { encoding: 'utf8' });
    const [first, second] = [analyzer.analyze(runOf(2)), analyzer.analyze(runOf(3, { seed: 2 }))];

    const words = script(a, b);
    assert.deepEqual([words.status, words.stderr], [0, '']);
    assert.deepEqual(words.stdout.split('\n'), [analyzer.line(first), analyzer.line(second), analyzer.pooledLine(analyzer.pool([first, second])[0]), '']);

    const data = script(a, '--json', b);
    assert.deepEqual([data.status, data.stderr], [0, '']);
    const said = JSON.parse(data.stdout) as { runs: (Run & { file: string })[]; pooled: Group[] };
    assert.deepEqual(said.runs, [
      { file: a, ...first },
      { file: b, ...second },
    ]);
    assert.deepEqual(said.pooled, analyzer.pool([first, second]));

    // One file that cannot be read as a log stops the script: nothing is printed for the others.
    const refused = script(a, other);
    assert.deepEqual([refused.status, refused.stdout, refused.stderr], [1, '', `${other}: not a log of the reaction board: no \`page: "reaction"\`\n`]);
    const missing = script(join(dir, 'missing.json'));
    assert.deepEqual([missing.status, missing.stdout], [1, '']);
    assert.match(missing.stderr, /missing\.json: /);
    for (const args of [[], ['--json'], [a, '--csv']]) {
      const usage = script(...args);
      assert.deepEqual([usage.status, usage.stdout, usage.stderr], [2, '', 'usage: node evals/reaction/analyze.mjs run.json [more.json ...] [--json]\n']);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the page itself

test('the page is one file that loads nothing and sends nothing', () => {
  const html = readFileSync(join(FOLDER, 'index.html'), 'utf8');
  for (const what of [/\bsrc(set)?\s*=/, /<link\b/, /@import/, /\burl\(/, /https?:/, /\bfetch\s*\(/, /XMLHttpRequest|WebSocket|EventSource|sendBeacon/, /\bimport\b/, /<(iframe|object|embed|img|form)\b/]) {
    assert.doesNotMatch(html, what);
  }
});

interface PageEvent {
  type: string;
  t: number;
  frame?: number;
  x?: number;
  y?: number;
  n?: number;
  cell?: number;
  blank?: number;
  verdict?: string;
  trusted?: boolean;
  detail?: number;
  button?: number;
  visibility?: string;
  focused?: boolean;
  state?: string;
  why?: string;
}
interface PageLog {
  page: string;
  version: number;
  config: Record<string, unknown>;
  env: { userAgent: string; devicePixelRatio: number };
  startedAt: number | null;
  endedAt: number;
  complete: boolean;
  counts: { targets: number; hits: number; misses: number; falseStarts: number };
  frames: { count: number; longestMs: number; perSecond: number[] };
  events: PageEvent[];
}
interface Point {
  x: number;
  y: number;
}
interface Spot extends Point {
  cell: number;
}
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Where the lit cell is, as a tool that reads the page's structure finds it: the one button named Target. */
const BY_NAME = `(() => {
  const lit = document.querySelector('#board [aria-label="Target"]');
  if (!lit) return null;
  const r = lit.getBoundingClientRect();
  return { cell: Number(lit.dataset.cell), x: r.left + r.width / 2, y: r.top + r.height / 2 };
})()`;
/** Where the lit cell is, as it can be seen: the one cell of the canvas whose middle is not white. */
const BY_PIXELS = `(() => {
  const board = document.getElementById('board'), box = board.getBoundingClientRect(), scale = board.width / box.width;
  const px = board.getContext('2d').getImageData(0, 0, board.width, board.height).data;
  for (let cell = 0; cell < 256; cell++) {
    const x = (cell % 16) * 40 + 20, y = Math.floor(cell / 16) * 40 + 20;
    const i = (Math.floor(y * scale) * board.width + Math.floor(x * scale)) * 4;
    if (px[i] !== 255 || px[i + 1] !== 255 || px[i + 2] !== 255) return { cell, x: box.left + x, y: box.top + y };
  }
  return null;
})()`;
/** The number the strip beside the board shows: 12 squares, the lowest bit on the left, black for a one. */
const STRIP = `(() => {
  const px = document.getElementById('strip').getContext('2d').getImageData(0, 4, 96, 1).data;
  let n = 0;
  for (let bit = 0; bit < 12; bit++) if (px[(bit * 8 + 4) * 4] < 128) n |= 1 << bit;
  return n;
})()`;
/** What the page says of itself, but for the count of hits. */
const WORDS = `document.documentElement.outerHTML.replace(/hits \\d+/, 'hits')`;
const RUN = `document.getElementById('run').textContent`;
const TARGET = `document.querySelector('#board [aria-label="Target"]')`;

/** Opens the page on a run from scratch. It goes by way of an empty page: a new fragment alone is not a new load. */
async function open(page: CdpPage, fragment: string): Promise<void> {
  await page.navigate('about:blank');
  await page.navigate(`${PAGE}#${fragment}`);
}
/** The lit cell, waited for: a target is lit on a frame, and in a random run after its blank. */
async function lit(page: CdpPage, how: string): Promise<Spot> {
  for (let i = 0; i < 500; i++) {
    const spot = (await page.eval(how)) as Spot | null;
    if (spot) return spot;
    await sleep(10);
  }
  throw new Error('no target was lit');
}
async function clickAt(page: CdpPage, at: Point): Promise<void> {
  await page.move(at.x, at.y);
  await page.press('left');
  await page.release('left');
}
/** A click at each of these points, sent with no wait between them: what the page does about one is not waited for. */
async function clicksAt(page: CdpPage, ...at: Point[]): Promise<void> {
  const sent: Promise<void>[] = [];
  for (const point of at) sent.push(page.move(point.x, point.y), page.press('left'), page.release('left'));
  await Promise.all(sent);
}
/** The middle of a cell of the board, in the page's own coordinates. */
async function middleOf(page: CdpPage, cell: number): Promise<Point> {
  const box = (await page.eval(`(r => ({ x: r.left, y: r.top }))(document.getElementById('board').getBoundingClientRect())`)) as Point;
  return { x: box.x + (cell % 16) * 40 + 20, y: box.y + Math.floor(cell / 16) * 40 + 20 };
}
/** The middle of the one element a selector finds. */
const middle = (page: CdpPage, selector: string) =>
  page.eval(`(r => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 }))(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`) as Promise<Point>;
/** The log the page shows once its run is over, waited for. */
async function logOfPage(page: CdpPage): Promise<PageLog> {
  for (let i = 0; i < 500; i++) {
    const text = (await page.eval(`document.getElementById('results').hidden ? '' : document.getElementById('log').value`)) as string;
    if (text) return JSON.parse(text) as PageLog;
    await sleep(10);
  }
  throw new Error('the page showed no log');
}
/** Leaves a script in the page that runs once, in the frame that lights the first target of the run. It is given
 *  `lit`, the lit cell, and `on`, the time on the page's clock. */
const atFirstTarget = (page: CdpPage, script: string) =>
  page.eval(`(() => {
    const board = document.getElementById('board');
    new MutationObserver((_, watch) => {
      const lit = board.querySelector('[aria-label="Target"]');
      if (!lit) return;
      watch.disconnect();
      const on = performance.now();
      ${script}
    }).observe(board, { subtree: true, attributes: true, attributeFilter: ['aria-label'] });
    return true;
  })()`);
/** Ends the run with Stop. */
async function stop(page: CdpPage): Promise<PageLog> {
  await clickAt(page, await middle(page, '#stop'));
  return logOfPage(page);
}
/** How often each kind of press is in a log: "pointerdown hit", "click paired". */
function tally(log: PageLog): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of log.events) if (e.type === 'pointerdown' || e.type === 'click') out[`${e.type} ${e.verdict}`] = (out[`${e.type} ${e.verdict}`] ?? 0) + 1;
  return out;
}
const targetsOf = (log: PageLog) => log.events.filter(e => e.type === 'target');
const hitOn = (log: PageLog, n: number) => log.events.find(e => e.verdict === 'hit' && e.n === n)!;

/** One headless browser for the page tests of this file, started by the first of them that runs. */
let started: Promise<CdpPage> | undefined;
const browser = () => (started ??= CdpPage.launch());
after(async () => {
  const page = await started?.catch(() => undefined);
  await page?.close();
});
const onPage = { skip: findChrome() ? false : 'no Chrome on this machine', timeout: 60_000 };
/** The seed of the two runs below, the cells of its first targets and its first blanks, in milliseconds. A seed
 *  lights the same cells however the board is drawn and whatever the mode. */
const SEED = 356;
const PLACES = [1, 63, 71, 57, 247, 4, 168, 76];
const BLANKS = [711, 608];

test('the page, dom and serial: hits, misses, and what is no press of the run', onPage, async () => {
  const page = await browser();
  await open(page, `seed=${SEED}&render=dom&mode=serial&by=Test%20run`);
  const shape = await page.eval(`(() => {
    const board = document.getElementById('board'), size = e => (r => [r.width, r.height])(e.getBoundingClientRect());
    return {
      board: [board.getAttribute('role'), board.getAttribute('aria-label'), ...size(board)],
      buttons: board.querySelectorAll('button[data-cell]').length,
      tab: [...new Set([...board.querySelectorAll('button')].map(b => b.tabIndex))],
      named: [...new Set([...board.querySelectorAll('button')].map(b => b.getAttribute('aria-label')))],
      cell: size(board.querySelector('[data-cell="17"]')),
      run: ${RUN},
    };
  })()`);
  // The Tab key goes to Start, not through the 256 cells.
  assert.deepEqual(shape, { board: ['group', 'Board', 640, 640], buttons: 256, tab: [-1], named: ['Cell'], cell: [40, 40], run: 'seed 356, dom, serial, 60 s, by test-run' });

  // Stop ends nothing where no run is on, even if something presses it.
  const forced = (id: string) => `(() => { const b = document.getElementById('${id}'), was = b.disabled; b.disabled = false; b.click(); b.disabled = was; return true; })()`;
  await page.eval(forced('stop'));
  assert.deepEqual(await page.eval(`[document.getElementById('results').hidden, document.getElementById('state').textContent]`), [true, 'Ready. Press Start, then press each target as it lights.']);
  // Before the run a press is no press of it. Neither is one made before Start and heard after.
  await clickAt(page, await middleOf(page, 100));
  await page.eval(`(() => { window.early = new MouseEvent('click', { bubbles: true, cancelable: true }); return true; })()`);
  await clickAt(page, await middle(page, '#start'));
  let spot = await lit(page, BY_NAME);
  assert.deepEqual(await page.eval(`['Target', 'Cell'].map(name => document.querySelectorAll('#board [aria-label="' + name + '"]').length)`), [1, 255]);
  await page.eval(`${TARGET}.dispatchEvent(window.early)`);
  // Start begins nothing where a run is on.
  await page.eval(forced('start'));

  const seen: number[] = [];
  for (let i = 0; i < 4; i++) {
    seen.push(spot.cell);
    await clickAt(page, spot);
    spot = await lit(page, BY_NAME);
  }
  // Another button than the main one is written down and is no press. A click with no pointerdown of the main
  // button before it is a press of its own, whatever it says of itself: this one says it is a first click.
  await page.eval(`${TARGET}.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2 }))`);
  assert.equal((await lit(page, BY_NAME)).cell, spot.cell);
  seen.push(spot.cell);
  await page.eval(`${TARGET}.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))`);
  spot = await lit(page, BY_NAME);
  // A press anywhere but on the lit cell is a miss, on the board or off it, and the target stays.
  const wrong = (spot.cell + 17) % 256;
  await clickAt(page, await middleOf(page, wrong));
  await clickAt(page, await middle(page, 'h1'));
  assert.equal((await lit(page, BY_NAME)).cell, spot.cell);
  // A pointerdown whose click never comes is a press all the same.
  seen.push(spot.cell);
  await page.eval(`${TARGET}.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))`);
  // A click that comes alone, as a press through accessibility does, is a press of its own: here right after that
  // pointerdown, which it does not end. The strip is read in the same breath, so no frame lies between the two.
  spot = await lit(page, BY_NAME);
  seen.push(spot.cell);
  const strip = await page.eval(`(() => { const n = ${STRIP}; ${TARGET}.click(); return n; })()`);
  await lit(page, BY_NAME);
  assert.equal(await page.eval(`document.getElementById('counts').textContent`), 'hits 7');
  // The page loses the keyboard, gets it back, and is hidden for a while: as far as it is told.
  await page.eval(`(() => {
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
    for (const state of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }
    delete document.visibilityState;
    return true;
  })()`);
  // The page is held for 200 ms, so no frame is painted in that time, and then left to paint again.
  await page.eval(`(() => { const until = performance.now() + 200; while (performance.now() < until) {} return true; })()`);
  await page.send('Runtime.evaluate', { expression: 'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))', awaitPromise: true });

  const log = await stop(page);
  assert.deepEqual([log.page, log.version, log.complete], ['reaction', 1, false]);
  assert.deepEqual(log.config, { seed: SEED, render: 'dom', mode: 'serial', seconds: 60, by: 'test-run', size: 16, cell: 40, blankMs: [500, 1500] });
  assert.deepEqual([typeof log.env.userAgent, log.env.devicePixelRatio], ['string', 1]);
  assert.deepEqual(log.counts, { targets: 8, hits: 7, misses: 2, falseStarts: 0 });
  assert.deepEqual(tally(log), {
    'click control': 2,
    'pointerdown idle': 1,
    'click idle': 1,
    'pointerdown control': 2,
    'click paired': 9,
    'pointerdown hit': 5,
    'pointerdown miss': 2,
    'pointerdown other_button': 1,
    'click hit': 2,
  });
  assert.equal(log.events.filter(e => e.type === 'start').length, 1);
  // The places follow from the seed: these are the cells of this seed, and the ones the script found lit.
  const targets = targetsOf(log);
  assert.deepEqual(targets.map(e => e.cell), PLACES);
  assert.deepEqual(seen, PLACES.slice(0, 7));
  assert.deepEqual(targets.map(e => e.n), [0, 1, 2, 3, 4, 5, 6, 7]);
  // A serial run has no blank: each target is lit on the first frame after the hit before it.
  for (const on of targets) {
    assert.equal(on.blank, undefined);
    if (on.n! > 0) assert.equal(on.frame, hitOn(log, on.n! - 1).frame! + 1, `target ${on.n}`);
  }
  // The clock: a hit comes after its target was lit, and the run is timed from its first target.
  for (let n = 0; n < 7; n++) assert.ok(hitOn(log, n).t >= targets[n].t, `hit ${n}`);
  assert.equal(log.startedAt, targets[0].t);
  const [start, end] = [log.events.find(e => e.type === 'start')!, log.events.at(-1)!];
  assert.deepEqual([start.visibility, typeof start.focused, end.type, end.why, end.t], ['visible', 'boolean', 'end', 'stopped', log.endedAt]);
  // What each press says of itself: where it was, which button or which click it was, and whether the browser was
  // given it as input. The events this script made in the page are not trusted.
  const presses = log.events.filter(e => e.type === 'pointerdown' || e.type === 'click');
  assert.deepEqual(presses.filter(e => e.verdict === 'miss').map(e => [e.cell, e.button, e.trusted]), [[wrong, 0, true], [-1, 0, true]]);
  assert.deepEqual(presses.filter(e => !e.trusted).map(e => [e.type, e.verdict, e.button ?? e.detail]), [
    ['click', 'control', 0],
    ['click', 'idle', 0],
    ['click', 'control', 0],
    ['pointerdown', 'other_button', 2],
    ['click', 'hit', 1],
    ['pointerdown', 'hit', 0],
    ['click', 'hit', 0],
  ]);
  assert.ok(presses.filter(e => e.verdict === 'paired').every(e => e.detail === 1 && e.trusted));
  // The frame a press is given is the one the strip showed as the page heard it.
  assert.equal(hitOn(log, 6).frame! % 4096, strip);
  // What the page was told of the keyboard and of being seen, and its frames: one wait of the 200 ms it was held.
  assert.deepEqual(log.events.filter(e => ['blur', 'focus', 'visibility'].includes(e.type)).slice(-4).map(e => [e.type, e.state]), [
    ['blur', undefined],
    ['focus', undefined],
    ['visibility', 'hidden'],
    ['visibility', 'visible'],
  ]);
  assert.deepEqual([log.frames.count >= 2, log.frames.perSecond.reduce((sum, n) => sum + n, 0)], [true, log.frames.count]);
  assert.ok(log.frames.longestMs >= 199.9, `its longest wait for a frame was ${log.frames.longestMs} ms`);

  const run = analyzer.analyze(log);
  assert.deepEqual(
    [run.render, run.mode, run.seed, run.by, run.complete, run.targets, run.hits, run.misses, run.falseStarts, run.untrusted, run.hidden],
    ['dom', 'serial', SEED, 'test-run', false, 8, 7, 2, 0, 3, 1],
  );
  assert.deepEqual([run.missRate, run.falseStartRate, run.reaction.n, run.visibleAtStart], [2 / 9, 0, 7, true]);
  assert.ok(run.clicksPerMinute > 0 && run.reactionsMs.every(ms => ms >= 0) && run.blurs >= 1);
  assert.match(analyzer.line(run), /^dom serial by test-run, seed 356: .* stopped before its time\), .*; 3 of the presses were events made by a script in the page; the page was out of view for some of the run$/);

  // What the page shows of a run that is over.
  const shown = (await page.eval(`(() => {
    const text = id => document.getElementById(id).textContent, save = document.getElementById('save');
    return [document.querySelectorAll('[aria-label="Target"]').length, text('state'), text('summary'), save.download, save.href.slice(0, 5),
      document.getElementById('start').disabled, document.getElementById('stop').disabled];
  })()`)) as unknown[];
  assert.match(String(shown[2]), /^7 hits, 2 misses, 0 false starts in [\d.]+ s: [\d.]+ clicks a minute\.$/);
  shown[2] = '';
  assert.deepEqual(shown, [0, 'Stopped before its time. Reload the page for another run.', '', 'reaction-dom-serial-test-run-seed356.json', 'blob:', true, true]);
});

test('the page, canvas and random: the same cells for the same seed, a blank before each, and presses in a blank', onPage, async () => {
  const page = await browser();
  // Two device pixels to the CSS pixel, as a dense display has: the board is drawn at that density.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
  try {
    await open(page, `seed=${SEED}&render=canvas&mode=random&by=test`);
    const shape = await page.eval(`(() => {
      const board = document.getElementById('board'), box = board.getBoundingClientRect();
      return [board.tagName, board.getAttribute('role'), board.getAttribute('aria-label'), box.width, box.height, board.width, board.height,
        document.querySelectorAll('#boardSlot *').length, document.querySelectorAll('[data-cell]').length, ${RUN}];
    })()`);
    assert.deepEqual(shape, ['CANVAS', 'img', 'Board', 640, 640, 1280, 1280, 1, 0, 'seed 356, canvas, random, 60 s, by test']);
    assert.equal(await page.eval(BY_PIXELS), null);

    // Start, and a press on the board right behind it: both go out with no wait between them. Nothing is lit yet.
    await clicksAt(page, await middle(page, '#start'), await middleOf(page, 136));

    let spot = await lit(page, BY_PIXELS);
    assert.equal(spot.cell, PLACES[0]);
    const words = await page.eval(WORDS);
    // A click made now, for the cell where the next target will be, and sent once that target is lit: it was made
    // before the target was there to react to.
    const next = await middleOf(page, PLACES[1]);
    await page.eval(`(() => { window.early = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: ${next.x}, clientY: ${next.y} }); return true; })()`);
    // A hit, and the same place again right behind it: the board is blank by then.
    await clicksAt(page, spot, spot);
    spot = await lit(page, BY_PIXELS);
    assert.equal(spot.cell, PLACES[1]);
    // Nothing but the pixels says where the target is: the page reads the same with another cell lit.
    assert.equal(await page.eval(WORDS), words);
    await page.eval(`document.getElementById('board').dispatchEvent(window.early)`);
    // A click on the board that says no place is on no cell. Neither is one that has the target's place and did
    // not reach the board. Two misses.
    await page.eval(`document.getElementById('board').click()`);
    await page.eval(`document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: ${spot.x}, clientY: ${spot.y} }))`);
    assert.equal((await lit(page, BY_PIXELS)).cell, spot.cell);
    await clickAt(page, spot);

    const log = await stop(page);
    assert.deepEqual(log.config, { seed: SEED, render: 'canvas', mode: 'random', seconds: 60, by: 'test', size: 16, cell: 40, blankMs: [500, 1500] });
    assert.equal(log.env.devicePixelRatio, 2);
    assert.deepEqual(log.counts, { targets: 2, hits: 2, misses: 2, falseStarts: 3 });
    assert.deepEqual(tally(log), { 'pointerdown control': 2, 'click paired': 6, 'pointerdown false_start': 2, 'pointerdown hit': 2, 'click false_start': 1, 'click miss': 2 });
    // The blanks follow from the seed too, and a target is lit no sooner than its blank after the start or the hit.
    const targets = targetsOf(log);
    assert.deepEqual(targets.map(e => [e.n, e.cell, e.blank]), [[0, PLACES[0], BLANKS[0]], [1, PLACES[1], BLANKS[1]]]);
    const began = log.events.find(e => e.type === 'start')!;
    assert.ok(targets[0].t - began.t >= BLANKS[0] - 0.11, `the first target came ${targets[0].t - began.t} ms after the start`);
    assert.ok(targets[1].t - hitOn(log, 0).t >= BLANKS[1] - 0.11, `the second target came ${targets[1].t - hitOn(log, 0).t} ms after the hit`);
    // A press is in the cell under its point. The click that was made early is on the lit cell, and is a false
    // start by its time.
    const starts = log.events.filter(e => e.verdict === 'false_start');
    assert.deepEqual(starts.map(e => [e.type, e.cell, e.trusted]), [['pointerdown', 136, true], ['pointerdown', PLACES[0], true], ['click', PLACES[1], false]]);
    assert.deepEqual([starts[0].x, starts[0].y], [340, 340]);
    assert.ok(starts[2].t < targets[1].t);
    assert.deepEqual(log.events.filter(e => e.verdict === 'miss').map(e => [e.type, e.cell, e.trusted]), [['click', -1, false], ['click', -1, false]]);

    const run = analyzer.analyze(log);
    assert.deepEqual([run.render, run.mode, run.hits, run.misses, run.falseStarts, run.missRate, run.falseStartRate, run.untrusted], ['canvas', 'random', 2, 2, 3, 2 / 4, 3 / 7, 3]);
  } finally {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  }
});

test('the page: a target is never in the cell of the one before it, and another fragment is another run', onPage, async () => {
  const page = await browser();
  // Seed 185 draws cell 84 twice running: the second draw is not a target.
  await open(page, `seed=185&by=${'a'.repeat(50)}`);
  assert.equal(await page.eval(RUN), `seed 185, dom, serial, 60 s, by ${'a'.repeat(40)}`);
  await clickAt(page, await middle(page, '#start'));
  for (let i = 0; i < 2; i++) await clickAt(page, await lit(page, BY_NAME));
  await lit(page, BY_NAME);
  const log = await stop(page);
  assert.deepEqual(targetsOf(log).map(e => e.cell), [84, 190, 46]);
  assert.equal(log.config.by, 'a'.repeat(40));

  await page.eval(`(() => { location.hash = '#seed=8&render=canvas&mode=random&seconds=30&by=Hand'; return true; })()`);
  let said: unknown;
  for (let i = 0; i < 300 && said !== 'seed 8, canvas, random, 30 s, by hand'; i++) {
    await sleep(10);
    said = await page.eval(`document.getElementById('run')?.textContent ?? ''`).catch(() => '');
  }
  assert.equal(said, 'seed 8, canvas, random, 30 s, by hand');
  assert.equal(await page.eval(`document.getElementById('board').tagName`), 'CANVAS');

  // That run, stopped in the blank before its first target: it never began. Start and Stop go out back to back.
  await clicksAt(page, await middle(page, '#start'), await middle(page, '#stop'));
  const never = await logOfPage(page);
  assert.deepEqual([never.startedAt, never.complete, never.counts], [null, false, { targets: 0, hits: 0, misses: 0, falseStarts: 0 }]);
  assert.equal(await page.eval(`document.getElementById('summary').textContent`), '0 hits, 0 misses, 0 false starts in 0 s: 0 clicks a minute.');
  const run = analyzer.analyze(never);
  assert.deepEqual([run.seconds, run.clicksPerMinute, run.targets, run.by], [0, 0, 0, 'hand']);
});

test('the page: a run ends by itself at its time, and a press at or after its end is no press of it', onPage, async () => {
  const page = await browser();
  await open(page, 'seconds=2');
  assert.equal(await page.eval(RUN), 'seed 1, dom, serial, 2 s, by unlabelled');
  // A script in the page holds it across the end of the run, so that the frame that ends the run comes late: the
  // run ends at its time all the same, and not when a frame came to see that it was over.
  await atFirstTarget(page, `const frame = () => {
    if (performance.now() < on + 1900) return requestAnimationFrame(frame);
    while (performance.now() < on + 2030) {}
  };
  requestAnimationFrame(frame);`);
  // Start by a click that comes alone: a press on a control is no press of the run, however it comes.
  await page.eval(`document.getElementById('start').click()`);
  const log = await logOfPage(page);
  assert.deepEqual([log.complete, log.counts], [true, { targets: 1, hits: 0, misses: 0, falseStarts: 0 }]);
  assert.deepEqual(log.config, { seed: 1, render: 'dom', mode: 'serial', seconds: 2, by: 'unlabelled', size: 16, cell: 40, blankMs: [500, 1500] });
  assert.ok(Math.abs(log.endedAt - log.startedAt! - 2000) < 0.11, `it ran ${log.endedAt - log.startedAt!} ms`);
  assert.deepEqual(tally(log), { 'click control': 1 });
  assert.deepEqual(log.events.at(-1), { type: 'end', t: log.endedAt, why: 'time' });
  // The cadence is of the run: a frame is counted in the second of the run it came in, and none after the end.
  const [first, second, ...more] = log.frames.perSecond;
  assert.deepEqual([more, first >= 1, second >= 1, first + second], [[], true, true, log.frames.count]);
  assert.deepEqual(await page.eval(`[document.querySelectorAll('[aria-label="Target"]').length, document.getElementById('state').textContent]`), [0, 'Done. Reload the page for another run.']);
  const run = analyzer.analyze(log);
  assert.deepEqual([run.complete, run.hits, run.clicksPerMinute, run.reaction.n, run.missRate, run.untrusted], [true, 0, 0, 0, null, 0]);
  assert.match(analyzer.line(run), /^dom serial by unlabelled, seed 1: 0\.0 clicks a minute \(0 hits in 2\.0 s\), /);

  // A run of one second, with a script in the page that holds the page from the frame of its first target until
  // just after its end, and then clicks the target and Stop. The page hears both before the frame that would have
  // ended the run: by the clock the run was over, so the click is no hit and Stop stops nothing.
  await open(page, 'seconds=1');
  await atFirstTarget(page, `while (performance.now() < on + 1000.5) {}
  lit.click();
  document.getElementById('stop').click();`);
  // This run is begun while the page is told that it is hidden and has not the keyboard.
  await page.eval(`(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.hasFocus = () => false;
    document.getElementById('start').click();
    delete document.visibilityState;
    delete document.hasFocus;
    return true;
  })()`);
  const late = await logOfPage(page);
  assert.deepEqual([late.complete, late.counts], [true, { targets: 1, hits: 0, misses: 0, falseStarts: 0 }]);
  const began = late.events.find(e => e.type === 'start')!;
  assert.deepEqual([began.visibility, began.focused], ['hidden', false]);
  const unseen = analyzer.analyze(late);
  assert.deepEqual([unseen.visibleAtStart, unseen.focusedAtStart], [false, false]);
  assert.match(analyzer.line(unseen), /; the page was out of view for some of the run$/);
  assert.deepEqual(tally(late), { 'click control': 2, 'click idle': 1 });
  const idle = late.events.find(e => e.verdict === 'idle')!;
  assert.ok(idle.t >= late.endedAt && idle.cell === 209, `the late click: ${JSON.stringify(idle)}`);
  assert.deepEqual(late.events.at(-1), { type: 'end', t: late.endedAt, why: 'time' });
  assert.ok(Math.abs(late.endedAt - late.startedAt! - 1000) < 0.11, `it ran ${late.endedAt - late.startedAt!} ms`);
});

test('the page: a fragment that asks for what the page does not have gives the run it has', onPage, async () => {
  const page = await browser();
  const links = `[...document.querySelectorAll('#other a')].map(a => a.getAttribute('href'))`;
  await open(page, 'seed=&render=svg&mode=fast&seconds=0&by=%20%21');
  assert.equal(await page.eval(RUN), 'seed 1, dom, serial, 60 s, by unlabelled');
  assert.deepEqual(await page.eval(links), ['#seed=1&render=canvas&mode=serial&seconds=60&by=unlabelled', '#seed=1&render=dom&mode=random&seconds=60&by=unlabelled']);
  // A word for the runner is cut to 40 characters, and does not end in a dash for it.
  await open(page, `seed=2.5&seconds=3601&by=${'a'.repeat(39)}%20b`);
  assert.equal(await page.eval(RUN), `seed 1, dom, serial, 60 s, by ${'a'.repeat(39)}`);
  await open(page, 'seed=4294967295&render=canvas&mode=random&seconds=3600&by=Hand');
  assert.equal(await page.eval(RUN), 'seed 4294967295, canvas, random, 3600 s, by hand');
  assert.deepEqual(await page.eval(links), ['#seed=4294967295&render=dom&mode=random&seconds=3600&by=hand', '#seed=4294967295&render=canvas&mode=serial&seconds=3600&by=hand']);
});
