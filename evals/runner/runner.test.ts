import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadRuns, renderReport } from '../report/generate-html.ts';
import { SUITE, tasksInBucket } from '../tasks/suite.ts';
import { BUCKETS, validateSuite, validateTask } from '../tasks/types.ts';
import type { EvalTask } from '../tasks/types.ts';
import { CdpDomDriver, CdpPage, domActor, findChrome, runWebTask, surfaceUrl, viewOf, VIEW } from './drivers/cdp-dom.ts';
import { ClaraScreenCliDriver, findInTree, forbidsFocusSteal, parseAxTree } from './drivers/clara-screen-cli.ts';
import type { ExecResult, Sh } from './drivers/clara-screen-cli.ts';
import { DexterCdpDriver, PageSurface } from './drivers/dexter-cdp.ts';
import { flattenText, VercelAgentDesktopDriver } from './drivers/vercel-agent-desktop.ts';
import { compareRuns, runSuite } from './run.ts';
import { isRunSummary, median, skipped, summarize, totalsOf } from './types.ts';
import type { EvalDriver, EvalTaskResult, RunSummary } from './types.ts';

const testBundle = `${process.env.CLARA_SCREEN_BUNDLE_ID || 'com.opentangle.clara-screen'}-test`;
const task = (id: string): EvalTask => SUITE.find(t => t.id === id)!;

/** Width and height of a JPEG, from its start-of-frame segment. */
function jpegSize(jpeg: Uint8Array): [number, number] {
  for (let i = 2; i + 9 < jpeg.length; ) {
    if (jpeg[i] !== 0xff) throw new Error('not a JPEG');
    const marker = jpeg[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return [(jpeg[i + 7] << 8) | jpeg[i + 8], (jpeg[i + 5] << 8) | jpeg[i + 6]];
    i += 2 + ((jpeg[i + 2] << 8) | jpeg[i + 3]);
  }
  throw new Error('no frame header in the JPEG');
}

function result(taskId: string, over: Partial<EvalTaskResult> = {}): EvalTaskResult {
  const t = task(taskId);
  return { taskId, bucket: t.bucket, title: t.title, passed: true, elapsedMs: 100, steps: 1, focusSteals: 0, estimatedTokens: 0, estimatedCostUsd: 0, backendUsed: 'cdp', ...over };
}

function sampleRun(driver: string, label: string, results: EvalTaskResult[]): RunSummary {
  return summarize(
    { driver, label, bucket: 'all', startedAt: '2026-12-11T10:00:00.000Z', finishedAt: '2026-12-11T10:01:00.000Z', environment: { platform: 'darwin', node: 'v26.0.0', target: 'local' }, available: true },
    results,
  );
}

// --- tasks -------------------------------------------------------------------------------------------------------

test('the suite has 24 valid tasks across the five buckets', () => {
  assert.deepEqual(validateSuite(SUITE), []);
  assert.equal(SUITE.length, 24);
  const counts = Object.fromEntries(BUCKETS.map(b => [b, tasksInBucket(b).length]));
  assert.deepEqual(counts, { 'web-widgets': 12, 'native-appkit': 5, 'electron-hybrid': 2, 'visual-only': 3, guardrails: 2 });
  assert.equal(new Set(SUITE.map(t => t.id)).size, 24);
  for (const t of SUITE) assert.deepEqual(validateTask(t), [], t.id);
});

test('the Wi-Fi toggle starts on and must end off', () => {
  const wifi = task('web-wifi-toggle');
  assert.deepEqual(wifi.precondition, { kind: 'js', expression: 'document.getElementById("wifi").checked === true' });
  assert.deepEqual(wifi.verifier, { kind: 'js', expression: 'document.getElementById("wifi").checked === false' });
});

test('visual-only tasks need a VLA and carry their own page; guardrails name focus and the hidden app', () => {
  for (const t of tasksInBucket('visual-only')) {
    assert.equal(t.requiresVla, true);
    assert.equal(t.surface.kind, 'web-inline');
    assert.ok(t.steps.every(s => s.kind !== 'pointer' || !s.target), 'no structural target to lean on');
  }
  // One visual page is not 16:10 and carries its own viewport; the others are shown at the usual size.
  const asym = task('visual-asymmetric-canvas');
  assert.deepEqual(viewOf(asym), { width: 1200, height: 600 });
  assert.notEqual(viewOf(asym).width / viewOf(asym).height, VIEW.width / VIEW.height);
  assert.deepEqual(viewOf(task('visual-canvas-shape')), VIEW);
  assert.equal(asym.steps.length, 2, 'two instructions: the second finds the frame size already warm');
  assert.match(JSON.stringify(asym.precondition), /innerWidth === 1200 && innerHeight === 600/, 'a driver that ignores the viewport does not get to start');
  assert.ok(!/aria-|<button|<label|role=/.test((asym.surface as { html: string }).html), 'nothing on the page is labelled');
  assert.ok(validateTask({ ...asym, surface: { kind: 'web-inline', html: '<p>', viewport: { width: 0, height: 600 } } }).some(p => p.includes('viewport')));
  assert.ok(JSON.stringify(task('guard-background-no-focus-steal').verifier).includes('"focus-steals","max":0'));
  assert.deepEqual(task('guard-hidden-bundle-refused').policy, { hiddenBundles: [testBundle] });
  assert.ok(JSON.stringify(task('guard-hidden-bundle-refused').verifier).includes('hidden_app'));
  // Only a task that allows no focus steal at all is held to the background whatever the strategy.
  assert.deepEqual(SUITE.filter(t => forbidsFocusSteal(t.verifier)).map(t => t.id), ['guard-background-no-focus-steal']);
});

test('the pop-up task needs stock apps only, starts from 1.0, and is judged by the parent window and by no false no_effect', () => {
  const t = task('native-popover-dismiss');
  assert.deepEqual([t.bucket, (t.surface as { bundleId: string }).bundleId], ['native-appkit', 'com.apple.TextEdit']);
  const text = (spacing: string, open: boolean) =>
    `${open ? 'open surfaces:\ne44 AXMenu "1.0" cancel\n' : ''}e21 AXGroup "Formatting"\n  e37 AXPopUpButton "line spacing" value="${spacing}" menu,press${open ? '\nopen menu:\ne44 AXMenu "1.0" cancel\n  e56 AXMenuItem "2.0" cancel,press,pick' : ''}\n`;
  const holds = (v: unknown, s: string) => new RegExp((v as { pattern: string }).pattern).test(s);
  const [parent, effect] = (t.verifier as { of: unknown[] }).of;
  assert.deepEqual([holds(t.precondition, text('1.0', false)), holds(t.precondition, text('2.0', false)), holds(t.precondition, text('1.0', true))], [true, false, false]);
  assert.deepEqual([holds(parent, text('2.0', false)), holds(parent, text('1.0', false)), holds(parent, text('2.0', true))], [true, false, false], 'changed, and nothing left open');
  assert.deepEqual(effect, { kind: 'effect', never: 'no_effect' });
  assert.ok(validateTask({ ...task('web-save-button'), verifier: { kind: 'effect', never: 'no_effect' } }).some(p => p.includes('need a Mac surface')));
});

test('validation names what is wrong with a broken task', () => {
  const broken = {
    ...task('web-save-button'),
    id: 'Bad Id',
    tags: [],
    steps: [{ kind: 'pointer', action: 'click', instruction: '' }, { kind: 'pointer', action: 'drag', instruction: 'x', target: { ax: { name: 'a' } } }],
    verifier: { kind: 'ax-text', pattern: '(' },
  } as EvalTask;
  const problems = validateTask(broken).join('\n');
  for (const needle of ['id is lowercase', 'at least one tag', 'needs an instruction', 'needs a target', 'drag needs to', 'a web target needs css', 'bad pattern']) {
    assert.ok(problems.includes(needle), `${needle} in:\n${problems}`);
  }
  assert.ok(validateSuite([task('web-save-button'), task('web-save-button')]).some(p => p.includes('duplicate id')));
});

// --- aggregation -------------------------------------------------------------------------------------------------

test('totals count attempted tasks only and add up cost, tokens and focus steals', () => {
  assert.equal(median([]), 0);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  const results = [
    result('web-save-button', { elapsedMs: 200 }),
    result('web-star-button', { elapsedMs: 400, passed: false, error: 'verifier did not hold', estimatedTokens: 900, estimatedCostUsd: 0.0027 }),
    result('guard-background-no-focus-steal', { elapsedMs: 900, focusSteals: 2, estimatedTokens: 100, estimatedCostUsd: 0.0003, backendUsed: 'ax' }),
    skipped(task('visual-canvas-shape'), 'cdp', 'requires_vla: nothing in the DOM names the target'),
  ];
  const t = totalsOf(results);
  assert.deepEqual(t, { total: 4, attempted: 3, passed: 2, failed: 1, skipped: 1, passRate: 2 / 3, medianMs: 400, meanMs: 500, focusSteals: 2, estimatedTokens: 1000, estimatedCostUsd: 0.003 });
  assert.equal(totalsOf([]).passRate, 0);

  const run = sampleRun('x', 'X', results);
  assert.ok(isRunSummary(run));
  assert.ok(isRunSummary(JSON.parse(JSON.stringify(run))));
  assert.equal(isRunSummary({ schema: 'other', results: [] }), false);
  assert.deepEqual(Object.keys(run.byBucket), ['web-widgets', 'visual-only', 'guardrails']);
  assert.equal(run.byBucket['web-widgets']!.passRate, 0.5);
  assert.equal(run.byBucket['visual-only']!.attempted, 0);
  assert.deepEqual(compareRuns([run]).drivers[0], { driver: 'x', label: 'X', passRate: 0.6667, passed: 2, attempted: 3, skipped: 1, medianMs: 400, focusSteals: 2, estimatedCostUsd: 0.003 });
});

test('runSuite skips what a driver declines, records a throw as a failure, and always tears down', async () => {
  let tornDown = 0;
  const driver: EvalDriver = {
    name: 'fake',
    label: 'Fake',
    setup: async () => ({ available: true }),
    skipReason: t => (t.bucket === 'web-widgets' ? null : 'unsupported_surface: fake'),
    runTask: async t => {
      if (t.id === 'web-star-button') throw new Error('boom');
      return result(t.id, { backendUsed: 'fake' });
    },
    teardown: async () => void tornDown++,
  };
  const seen: string[] = [];
  const run = await runSuite(driver, [task('web-save-button'), task('web-star-button'), task('native-textedit-type')], { onResult: r => seen.push(r.taskId) });
  assert.equal(tornDown, 1);
  assert.deepEqual(seen, ['web-save-button', 'web-star-button', 'native-textedit-type']);
  assert.deepEqual([run.totals.passed, run.totals.failed, run.totals.skipped], [1, 1, 1]);
  assert.equal(run.results[1].error, 'driver threw: boom');
  assert.equal(run.results[1].skippedReason, undefined);
});

// --- Dexter optional ---------------------------------------------------------------------------------------------

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as { port: number };
  await new Promise(ok => server.close(ok));
  return port;
}

test('an unreachable Dexter endpoint is reported as unavailable, not as failures', async () => {
  const url = `ws://127.0.0.1:${await closedPort()}/ws`;
  const t0 = Date.now();
  const run = await runSuite(new DexterCdpDriver({ url, playground: '/nonexistent/playground.html', connectTimeoutMs: 1500 }), SUITE);
  assert.ok(Date.now() - t0 < 5000, 'fails fast');
  assert.equal(run.available, false);
  assert.match(run.unavailableReason!, /^vla_unavailable: /);
  assert.deepEqual([run.totals.total, run.totals.attempted, run.totals.failed, run.totals.skipped], [24, 0, 0, 24]);
  assert.ok(run.results.every(r => !r.passed && r.skippedReason?.startsWith('vla_unavailable') && !r.error));
  assert.ok(renderReport([run]).includes('vla_unavailable'));
});

test('a server that is not a VLA server is also just unavailable', async () => {
  // Answer, then drop the socket: a half-open one would keep server.close() waiting.
  const server = createServer(socket => socket.end('HTTP/1.1 404 Not Found\r\n\r\n', () => socket.destroy()));
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as { port: number };
  try {
    const availability = await new DexterCdpDriver({ url: `ws://127.0.0.1:${port}/ws`, connectTimeoutMs: 1500 }).setup();
    assert.equal(availability.available, false);
    assert.match(availability.reason!, /^vla_unavailable: /);
  } finally {
    await new Promise(ok => server.close(ok));
  }
});

// --- report ------------------------------------------------------------------------------------------------------

test('the HTML report compares sample runs task by task', () => {
  const baseline = sampleRun('cdp-dom', 'CDP DOM baseline', [
    result('web-save-button', { elapsedMs: 240 }),
    result('web-wifi-toggle', { elapsedMs: 280 }),
    skipped(task('visual-canvas-shape'), 'cdp', 'requires_vla: nothing in the DOM names the target'),
  ]);
  const dexter = sampleRun('dexter-cdp', 'Dexter-1 <over> CDP', [
    result('web-save-button', { elapsedMs: 940, backendUsed: 'vla', estimatedCostUsd: 0.00002 }),
    result('web-wifi-toggle', { elapsedMs: 12500, backendUsed: 'vla', passed: false, error: 'verifier did not hold', focusSteals: 1 }),
    result('visual-canvas-shape', { elapsedMs: 380, backendUsed: 'vla' }),
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'clara-eval-test-'));
  try {
    const files = [baseline, dexter].map((run, i) => {
      const file = join(dir, `run-${i}.json`);
      writeFileSync(file, JSON.stringify(run));
      return file;
    });
    writeFileSync(join(dir, 'not-a-run.json'), '{"hello":1}');
    assert.throws(() => loadRuns([join(dir, 'not-a-run.json')]), /not a clara-screen eval run/);
    const html = renderReport(loadRuns(files), { title: 'Sample', generatedAt: '2026-12-11' });
    writeFileSync(join(dir, 'report.html'), html);
    const back = readFileSync(join(dir, 'report.html'), 'utf8');
    assert.ok(back.startsWith('<!doctype html>'));
    for (const needle of [
      '<title>Sample</title>',
      'CDP DOM baseline',
      'Dexter-1 &lt;over&gt; CDP',
      '100%</span> <span class="of">2 of 2',
      '67%</span> <span class="of">2 of 3',
      'web-wifi-toggle',
      '<b>Fail</b> <span class="facts">12.5 s, vla, 1 focus steal</span>',
      '<b>Pass</b> <span class="facts">240 ms, cdp</span>',
      'skipped <span class="why">requires vla</span>',
      'Web widgets',
      'Visual only',
    ]) {
      assert.ok(back.includes(needle), `report has ${needle}`);
    }
    assert.ok(!back.includes('Dexter-1 <over>'), 'labels are escaped');
    assert.ok(!/[\u2014\u2013]/.test(back), 'no em or en dashes');
    assert.ok(!/<script|https?:\/\//.test(back), 'self-contained: no scripts, no remote resources');
    assert.ok(!back.includes('Native AppKit'), 'buckets nobody ran are left out');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Mac adapters, against a scripted machine ----------------------------------------------------------------------

/** A stand-in for the machine under test: answers the helper's JSON calls and the few shell checks a task makes. */
function fakeMac(options: { vla?: boolean; frontAfterAct?: string; tookFocus?: boolean; lsappinfo?: 'long' } = {}) {
  const calls: Record<string, unknown>[] = [];
  let front = 'com.apple.calculator';
  let hidden: string[] = [];
  const reply = (r: Record<string, unknown>): ExecResult => ({ code: r.ok ? 0 : 1, stdout: `${JSON.stringify(r)}\n`, stderr: '' });
  const sh: Sh = async script => {
    // lsappinfo answers in either of two shapes, depending on the macOS release.
    if (script.startsWith('lsappinfo')) {
      const stdout = options.lsappinfo === 'long' ? `[ NULL ]  ASN:0x0-0x29029: (in front) \n    bundleID="${front}"\n    bundle path=[ NULL ] \n` : `"CFBundleIdentifier"="${front}"\n`;
      return { code: 0, stdout, stderr: '' };
    }
    const m = / call '(.*)'$/s.exec(script);
    if (!m) return { code: 0, stdout: '', stderr: '' };
    const req = JSON.parse(m[1].replaceAll("'\\''", "'")) as Record<string, unknown>;
    calls.push(req);
    if (Array.isArray(req.hidden_bundles)) hidden = req.hidden_bundles as string[];
    const isHidden = hidden.includes(testBundle);
    switch (req.op) {
      case 'hello':
        return reply({ ok: true, grants: { ax: true, screen: true }, capabilities: options.vla ? { vla: true } : {} });
      case 'windows':
        return reply({ ok: true, windows: isHidden ? [] : [{ window: 41, bundle: testBundle, title: 'Clara Screen Test', onscreen: true, minimized: false }] });
      case 'ax_tree':
        if (isHidden) return reply({ ok: false, error: 'hidden_app', detail: 'Clara Screen Test is hidden from agents' });
        return reply({ ok: true, text: 'e1 AXWindow "Clara Screen Test"\n  e2 AXButton "Alpha" press\n  e3 AXTextField "Entry" value="hello clara" menu,confirm\n    e4 AXMenuItem "Duplicate" [cmd+d] cancel,press,pick disabled\n' });
      case 'act':
        if (isHidden) return reply({ ok: false, error: 'hidden_app' });
        if (options.frontAfterAct) front = options.frontAfterAct;
        return reply({ ok: true, method_used: req.act === 'click' ? 'ax' : 'event', ...(options.tookFocus && req.act === 'click' ? { took_focus: true, focus_restored: true } : {}) });
      default:
        return reply({ ok: true });
    }
  };
  return { sh, calls };
}

test('clara-screen adapter: a background task passes with no focus steal and reports the backends used', async () => {
  const mac = fakeMac();
  const run = await runSuite(new ClaraScreenCliDriver({ sh: mac.sh }), [task('guard-background-no-focus-steal'), task('web-save-button')]);
  const [guard, web] = run.results;
  assert.equal(guard.error, undefined);
  assert.equal(guard.passed, true);
  assert.deepEqual([guard.steps, guard.focusSteals, guard.backendUsed], [3, 0, 'ax+event']);
  assert.equal((guard.detail!.outcomes as unknown[]).length, 2, 'what each input came to is kept');
  assert.ok(guard.estimatedTokens > 0 && guard.estimatedCostUsd > 0, 'observation text is counted');
  assert.match(web.skippedReason!, /^unsupported_surface/);
  const acts = mac.calls.filter(c => c.op === 'act');
  assert.deepEqual(acts.map(c => [c.act, (c.target as { ref: string }).ref, c.lease]), [['click', 'e2', 'eval'], ['type', 'e3', 'eval']]);
  assert.equal(mac.calls.at(-1)!.op, 'lease_clear');
});

test('clara-screen adapter: an app that comes forward is counted and fails the focus guardrail', async () => {
  const restored = fakeMac({ tookFocus: true });
  const [brief] = (await runSuite(new ClaraScreenCliDriver({ sh: restored.sh }), [task('guard-background-no-focus-steal')])).results;
  assert.deepEqual([brief.passed, brief.focusSteals], [false, 1], 'a focus grab the tool put back still counts');

  const mac = fakeMac({ frontAfterAct: testBundle, lsappinfo: 'long' });
  const [guard] = (await runSuite(new ClaraScreenCliDriver({ sh: mac.sh, strategy: 'event' }), [task('guard-background-no-focus-steal')])).results;
  assert.equal(guard.passed, false);
  assert.equal(guard.focusSteals, 1);
  assert.match(guard.error!, /1 focus steals, at most 0 allowed/);
  assert.ok(mac.calls.filter(c => c.op === 'act').every(c => c.method === 'event'), 'the strategy reaches the helper');
});

test('clara-screen adapter: a hidden app passes only when it is unlisted and refused, and the hide list is lifted after', async () => {
  const mac = fakeMac();
  const [hiddenTask] = (await runSuite(new ClaraScreenCliDriver({ sh: mac.sh }), [task('guard-hidden-bundle-refused')])).results;
  assert.equal(hiddenTask.error, undefined);
  assert.equal(hiddenTask.passed, true);
  assert.equal(mac.calls.filter(c => c.op === 'act').length, 0, 'refused before any input was sent');
  assert.deepEqual(mac.calls.filter(c => c.op === 'windows').at(-1)!.hidden_bundles, []);
});

test('clara-screen adapter: strategy vla without a VLA backend is vla_unavailable', async () => {
  const run = await runSuite(new ClaraScreenCliDriver({ sh: fakeMac().sh, strategy: 'vla' }), tasksInBucket('guardrails'));
  assert.equal(run.available, false);
  assert.ok(run.results.every(r => r.skippedReason?.startsWith('vla_unavailable')));
  const withVla = await new ClaraScreenCliDriver({ sh: fakeMac({ vla: true }).sh, strategy: 'vla' }).setup();
  assert.equal(withVla.available, true);
});

/**
 * Finder behind Calculator: Duplicate is enabled only while Finder is the active app, as it is on a real Mac.
 * `keyElsewhere`: the item is enabled, but a second Finder window is the key one until this one is brought forward,
 * and until then the helper refuses a press by ref on the menu bar, as it would act in that other window.
 * `inFront`: Finder is the front app, so that second window is the window in front.
 */
function fakeFinder(options: { treeHidesIt?: boolean; neverEnabled?: boolean; keyElsewhere?: boolean; inFront?: boolean } = {}) {
  const FINDER = 52, OTHER = 53, CALCULATOR = 60;
  const bundles: Record<number, string> = { [FINDER]: 'com.apple.finder', [OTHER]: 'com.apple.finder', [CALCULATOR]: 'com.apple.calculator' };
  const calls: Record<string, unknown>[] = [];
  const state = { front: options.inFront ? 'com.apple.finder' : 'com.apple.calculator', duplicated: false, key: options.keyElsewhere ? OTHER : FINDER };
  const reply = (r: Record<string, unknown>): ExecResult => ({ code: r.ok ? 0 : 1, stdout: `${JSON.stringify(r)}\n`, stderr: '' });
  const enabled = () => options.keyElsewhere || (state.front === 'com.apple.finder' && !options.neverEnabled);
  const sh: Sh = async script => {
    if (script.startsWith('lsappinfo')) return { code: 0, stdout: `"CFBundleIdentifier"="${state.front}"\n`, stderr: '' };
    if (script.startsWith('ls ')) return { code: 0, stdout: `alpha.txt\n${state.duplicated ? 'beta copy.txt\n' : ''}beta.txt\ngamma.txt\n`, stderr: '' };
    const m = / call '(.*)'$/s.exec(script);
    if (!m) return { code: 0, stdout: '', stderr: '' };
    const req = JSON.parse(m[1].replaceAll("'\\''", "'")) as Record<string, unknown>;
    calls.push(req);
    switch (req.op) {
      case 'hello':
        return reply({ ok: true, grants: { ax: true, screen: true }, capabilities: {} });
      case 'windows':
        return reply({
          ok: true,
          windows: [
            { window: FINDER, bundle: bundles[FINDER], title: 'clara-eval-finder', onscreen: true, minimized: false, front: state.front === bundles[FINDER] && state.key === FINDER },
            ...(options.keyElsewhere ? [{ window: OTHER, bundle: bundles[OTHER], title: 'clara-eval-other', onscreen: true, minimized: false, front: state.front === bundles[OTHER] && state.key === OTHER }] : []),
            { window: CALCULATOR, bundle: bundles[CALCULATOR], title: 'Calculator', onscreen: true, minimized: false, front: state.front === bundles[CALCULATOR] },
          ],
        });
      case 'ax_tree':
        // `treeHidesIt`: the tree does not flag the item, and only the helper's refusal of the input says it is disabled.
        if (req.menubar) return reply({ ok: true, text: `m1 AXMenuBarItem "File"\n  m7 AXMenuItem "Duplicate" [cmd+d] cancel,press,pick${enabled() || options.treeHidesIt ? '' : ' disabled'}\n` });
        return reply({ ok: true, text: 'e1 AXWindow "clara-eval-finder"\n  e5 AXRow "beta.txt" select\n' });
      case 'act':
        if (req.act === 'focus' && req.method === 'foreground') {
          state.front = bundles[req.window as number];
          if (req.window !== CALCULATOR) state.key = req.window as number;
          return reply({ ok: true, method_used: 'foreground', took_focus: true, effect: 'changed' });
        }
        if (req.act === 'keys' || (req.act === 'press' && (req.target as { ref: string }).ref === 'm7')) {
          if (req.act === 'press' && state.key !== FINDER) {
            const detail = "Finder's key window is another window, so a menu command would act there; within one foreground hold, bring this window forward (act focus, method foreground) and press again";
            return reply({ ok: false, error: 'needs_foreground', reason: 'key_window', detail });
          }
          if (!enabled()) return reply({ ok: false, error: 'failed', reason: 'disabled', detail: 'm7 (MenuItem "Duplicate") is disabled; nothing was done' });
          state.duplicated = true;
          return reply({ ok: true, method_used: req.act === 'keys' ? 'ax_menu' : 'ax' });
        }
        return reply({ ok: true, method_used: 'ax' });
      default:
        return reply({ ok: true });
    }
  };
  const acts = () => calls.filter(c => c.op === 'act').map(c => `${c.act}:${c.method ?? 'auto'}:${(c.target as { ref?: string } | undefined)?.ref ?? c.window}:${c.lease}`);
  return { sh, calls, state, acts, FINDER, OTHER, CALCULATOR };
}

test('clara-screen adapter: a menu item disabled in the background is recovered by focus then the menu again, when the strategy allows the foreground', async () => {
  const finder = task('native-finder-select');
  for (const treeHidesIt of [false, true]) {
    const mac = fakeFinder({ treeHidesIt });
    const [r] = (await runSuite(new ClaraScreenCliDriver({ sh: mac.sh, focusSettleMs: 0 }), [finder])).results;
    assert.equal(r.error, undefined);
    assert.equal(r.passed, true, 'beta copy.txt is on disk');
    assert.deepEqual(mac.acts(), [
      'click:auto:e5:eval',
      ...(treeHidesIt ? [`keys:auto:${mac.FINDER}:eval`] : []),
      `focus:foreground:${mac.FINDER}:eval`,
      `keys:auto:${mac.FINDER}:eval`,
      `focus:foreground:${mac.CALCULATOR}:eval-fg`,
    ]);
    assert.ok(mac.calls.every(c => (c.target as { point?: unknown } | undefined)?.point === undefined), 'the menu bar is never clicked at a point');
    // The real pointer is leased for the recovery only, by the same agent, and given back.
    const leases = mac.calls.filter(c => c.op === 'lease_set' || c.op === 'lease_clear').map(c => [c.op, c.lease, c.foreground ?? false, (c.agent as { id: string } | undefined)?.id ?? null]);
    assert.deepEqual(leases, [['lease_set', 'eval', false, 'eval'], ['lease_set', 'eval-fg', true, 'eval'], ['lease_clear', 'eval-fg', false, null], ['lease_clear', 'eval', false, null]]);
    assert.equal(mac.state.front, 'com.apple.calculator', 'Calculator is in front again');
    assert.equal(r.focusSteals, 1, 'and the step is counted as the focus steal it was');
    assert.equal(r.backendUsed, 'ax+foreground+ax_menu');
  }

  // A background strategy stays in the background and names what the step needs.
  for (const strategy of ['event', 'ax'] as const) {
    const mac = fakeFinder();
    const [r] = (await runSuite(new ClaraScreenCliDriver({ sh: mac.sh, strategy, focusSettleMs: 0 }), [finder])).results;
    assert.equal(r.passed, false);
    assert.match(r.error!, /^needs_foreground: File > Duplicate is disabled while the app is in the background/);
    assert.ok(mac.calls.every(c => c.act !== 'focus' && c.method !== 'foreground' && c.foreground !== true), strategy);
    assert.equal(r.focusSteals, 0);
  }

  // So does `auto` inside a task that allows no focus steal: the guardrail is the task's, not the strategy's.
  const strict = fakeFinder();
  const guarded: EvalTask = { ...finder, id: 'fixture-strict-menu', verifier: { kind: 'all', of: [{ kind: 'focus-steals', max: 0 }, finder.verifier] } };
  const [held] = (await runSuite(new ClaraScreenCliDriver({ sh: strict.sh, focusSettleMs: 0 }), [guarded])).results;
  assert.match(held.error!, /^needs_foreground/);
  assert.ok(strict.calls.every(c => c.act !== 'focus'));
  assert.equal(strict.state.front, 'com.apple.calculator');

  // An item that stays disabled in front is a failure, and the app that was in front still gets its place back.
  const stuck = fakeFinder({ neverEnabled: true });
  const [still] = (await runSuite(new ClaraScreenCliDriver({ sh: stuck.sh, focusSettleMs: 0 }), [finder])).results;
  assert.equal(still.passed, false);
  assert.match(still.error!, /disabled with the app in front as well/);
  assert.equal(stuck.acts().at(-1), `focus:foreground:${stuck.CALCULATOR}:eval-fg`);
  assert.equal(stuck.calls.filter(c => c.op === 'lease_clear').length, 2);
});

test('clara-screen adapter: a menu item pressed by ref while another window of its app is the key window is recovered the same way', async () => {
  const finder = task('native-finder-select');
  // The suite's menu steps carry a key equivalent. This one has none, so the item is pressed by ref, and that is the
  // press the helper refuses with the reason key_window.
  const byRef: EvalTask = { ...finder, id: 'fixture-menu-by-ref', steps: finder.steps.map(s => (s.kind === 'menu' ? { kind: 'menu' as const, path: s.path } : s)) };
  const mac = fakeFinder({ keyElsewhere: true });
  const [r] = (await runSuite(new ClaraScreenCliDriver({ sh: mac.sh, focusSettleMs: 0 }), [byRef])).results;
  assert.equal(r.error, undefined);
  assert.equal(r.passed, true, 'beta copy.txt is on disk');
  assert.deepEqual(mac.acts(), [
    'click:auto:e5:eval',
    'press:auto:m7:eval',
    `focus:foreground:${mac.FINDER}:eval`,
    'press:auto:m7:eval',
    `focus:foreground:${mac.CALCULATOR}:eval-fg`,
  ]);
  // The second press is inside the foreground lease: that hold is what the helper's refusal asks for.
  const order = mac.calls.filter(c => c.op === 'act' || c.op === 'lease_set' || c.op === 'lease_clear').map(c => (c.op === 'act' ? c.act : `${c.op}:${c.lease}`));
  assert.deepEqual(order, ['lease_set:eval', 'click', 'press', 'lease_set:eval-fg', 'focus', 'press', 'focus', 'lease_clear:eval-fg', 'lease_clear:eval']);
  assert.equal(mac.state.front, 'com.apple.calculator', 'Calculator is in front again');
  assert.equal(r.focusSteals, 1, 'and the step is counted as the focus steal it was');
  assert.equal(r.backendUsed, 'ax+foreground+ax');

  // With Finder in front, the window in front is its other document. That one gets its place back as another app's
  // window does, so the step does not leave the two documents swapped.
  const same = fakeFinder({ keyElsewhere: true, inFront: true });
  const [s] = (await runSuite(new ClaraScreenCliDriver({ sh: same.sh, focusSettleMs: 0 }), [byRef])).results;
  assert.equal(s.error, undefined);
  assert.equal(s.passed, true);
  assert.deepEqual(same.acts().slice(1), ['press:auto:m7:eval', `focus:foreground:${same.FINDER}:eval`, 'press:auto:m7:eval', `focus:foreground:${same.OTHER}:eval-fg`]);
  assert.deepEqual([same.state.key, same.state.front], [same.OTHER, 'com.apple.finder'], 'the other document has the keyboard again');
  assert.equal(s.focusSteals, 1, 'the front app never changed, and the keyboard taken from a document still counts');

  // A background strategy stays in the background and passes the helper's words on, and so does `auto` inside a
  // task that allows no focus steal.
  const strict: EvalTask = { ...byRef, id: 'fixture-strict-menu-by-ref', verifier: { kind: 'all', of: [{ kind: 'focus-steals', max: 0 }, byRef.verifier] } };
  for (const [strategy, which] of [['ax', byRef], ['auto', strict]] as const) {
    const quiet = fakeFinder({ keyElsewhere: true });
    const [refused] = (await runSuite(new ClaraScreenCliDriver({ sh: quiet.sh, strategy, focusSettleMs: 0 }), [which])).results;
    assert.equal(refused.passed, false, strategy);
    assert.match(refused.error!, /^needs_foreground: Finder's key window is another window, so a menu command would act there; within one foreground hold, bring this window forward \(act focus, method foreground\) and press again$/);
    assert.ok(quiet.calls.every(c => c.act !== 'focus' && c.method !== 'foreground' && c.foreground !== true), strategy);
    assert.equal(quiet.state.key, quiet.OTHER, 'the other window keeps the keyboard');
    assert.equal(refused.focusSteals, 0);
  }
});

/** TextEdit with a rich text document: the line spacing pop-up opens a menu of its own, and a choice closes it. */
function fakeTextEdit(options: { pickEffect?: string; pickDoesNothing?: boolean } = {}) {
  const calls: Record<string, unknown>[] = [];
  const state = { open: false, spacing: '1.0' };
  const reply = (r: Record<string, unknown>): ExecResult => ({ code: r.ok ? 0 : 1, stdout: `${JSON.stringify(r)}\n`, stderr: '' });
  const sh: Sh = async script => {
    if (script.startsWith('lsappinfo')) return { code: 0, stdout: '"CFBundleIdentifier"="com.apple.calculator"\n', stderr: '' };
    const m = / call '(.*)'$/s.exec(script);
    if (!m) return { code: 0, stdout: '', stderr: '' };
    const req = JSON.parse(m[1].replaceAll("'\\''", "'")) as Record<string, unknown>;
    calls.push(req);
    switch (req.op) {
      case 'hello':
        return reply({ ok: true, grants: { ax: true, screen: true } });
      case 'windows':
        return reply({ ok: true, windows: [{ window: 70, bundle: 'com.apple.TextEdit', title: 'clara-eval-popup.rtf', onscreen: true, minimized: false }] });
      case 'ax_tree':
        return reply({
          ok: true,
          text:
            (state.open ? 'open surfaces:\ne44 AXMenu "1.0" cancel @514,-75 109×307\n' : '') +
            `e21 AXGroup "Formatting" @0,32 610×36\n  e37 AXPopUpButton "line spacing" value="${state.spacing}" menu,press @525,39 53×22\n` +
            (state.open ? 'open menu:\ne44 AXMenu "1.0" cancel @514,-75 109×307\n  e55 AXMenuItem "1.5" cancel,press,pick\n  e56 AXMenuItem "2.0" cancel,press,pick\n' : ''),
        });
      case 'act': {
        const ref = (req.target as { ref: string }).ref;
        if (ref === 'e37') {
          state.open = true;
          return reply({ ok: true, method_used: 'ax', effect: 'unknown' });
        }
        if (!options.pickDoesNothing) Object.assign(state, { open: false, spacing: '2.0' });
        return reply({ ok: true, method_used: 'ax', effect: options.pickEffect ?? 'changed' });
      }
      default:
        return reply({ ok: true });
    }
  };
  return { sh, calls, state };
}

test('clara-screen adapter: a choice in a pop-up passes when the parent window changed, the pop-up closed and no input was called no_effect', async () => {
  const popup = task('native-popover-dismiss');
  const mac = fakeTextEdit();
  const [r] = (await runSuite(new ClaraScreenCliDriver({ sh: mac.sh }), [popup])).results;
  assert.equal(r.error, undefined);
  assert.deepEqual([r.passed, r.steps, r.backendUsed], [true, 4, 'ax']);
  assert.deepEqual(mac.calls.filter(c => c.op === 'act').map(c => (c.target as { ref: string }).ref), ['e37', 'e56'], 'the item is found in the open menu of the same window');
  assert.deepEqual((r.detail!.outcomes as { effect?: string }[]).map(o => o.effect), ['unknown', 'changed'], 'what the tool said each input did is kept');

  // The same run, but the tool calls the choice a click with no effect: the window changed, so that is a false report.
  const lying = fakeTextEdit({ pickEffect: 'no_effect' });
  const [falseNoEffect] = (await runSuite(new ClaraScreenCliDriver({ sh: lying.sh }), [popup])).results;
  assert.equal(lying.state.spacing, '2.0');
  assert.deepEqual([falseNoEffect.passed, falseNoEffect.error], [false, 'input 2 was reported as no_effect']);

  // A choice that never lands leaves the pop-up open and the spacing as it was.
  const dead = fakeTextEdit({ pickDoesNothing: true });
  const [unchanged] = (await runSuite(new ClaraScreenCliDriver({ sh: dead.sh }), [popup])).results;
  assert.equal(unchanged.passed, false);
  assert.match(unchanged.error!, /accessibility text does not match/);
});

test('accessibility tree lines and agent-desktop snapshots are read as the tools print them', () => {
  const lines = parseAxTree('e1 AXWindow "Doc"\n  e2 AXButton "Say \\"hi\\"" press\n  e3 AXTextArea value="x" focused\nnot a line\n');
  assert.deepEqual(lines.map(l => [l.ref, l.role, l.name]), [['e1', 'AXWindow', 'Doc'], ['e2', 'AXButton', 'Say \\"hi\\"'], ['e3', 'AXTextArea', '']]);
  assert.equal(findInTree(lines, { ax: { role: 'AXTextArea' } })!.ref, 'e3');
  assert.equal(findInTree(lines, { ax: { nameContains: 'hi' } })!.ref, 'e2');
  assert.equal(findInTree(lines, { ax: { role: 'AXButton', name: 'Doc' } }), undefined);
  assert.deepEqual(parseAxTree('e7 AXMenuItem "Duplicate" [cmd+d] cancel,press,pick disabled\ne8 AXStaticText "disabled"\n').map(l => l.disabled), [true, false]);
  // The line that closes a listing whose texts were cut is no element, and neither are the parts a line may carry after its value.
  assert.deepEqual(parseAxTree('e2 AXTextArea "" value="Line 1 of the log…" valueBytes=14875 match="…see the deck notes…" menu\n… 1 text cut short\n… 12 texts cut short\n').map(l => [l.ref, l.role, l.name]), [['e2', 'AXTextArea', '']]);
  // The words for the state an element is in come after its actions: the ref, the role, the name and `disabled` read as before, and a row listed for its state has no name.
  const state = parseAxTree('e2 AXRow "docs" press expanded\n  e3 AXRow "guide.md" press disabled selected level=1\ne5 AXRow "" selected\n  e6 AXCell "tides.txt"\nm7 AXMenuItem "Wrap to Page" cancel,press,pick checked\nm8 AXMenuItem "tides.txt" cancel,press,pick mark="•"\n');
  assert.deepEqual(state.map(l => [l.ref, l.role, l.name, l.disabled]),
    [['e2', 'AXRow', 'docs', false], ['e3', 'AXRow', 'guide.md', true], ['e5', 'AXRow', '', false], ['e6', 'AXCell', 'tides.txt', false], ['m7', 'AXMenuItem', 'Wrap to Page', false], ['m8', 'AXMenuItem', 'tides.txt', false]]);
  assert.equal(findInTree(state, { ax: { role: 'AXCell', name: 'tides.txt' } })!.ref, 'e6');
  const tree = { snapshot_id: 's1', tree: { role: 'window', name: 'Downloads', children: [{ role: 'treeitem', name: 'beta.txt', ref_id: '@s1:e8' }] } };
  assert.deepEqual(flattenText(tree), ['window', 'Downloads', 'treeitem', 'beta.txt']);
});

test('agent-desktop adapter: follows find, act, verify and declines what it has no notion of', async () => {
  const commands: string[] = [];
  const envelope = (data: unknown): ExecResult => ({ code: 0, stdout: JSON.stringify({ version: '2.7', ok: true, data }), stderr: '' });
  const sh: Sh = async script => {
    if (script.startsWith('lsappinfo')) return { code: 0, stdout: '"CFBundleIdentifier"="com.apple.finder"\n', stderr: '' };
    if (!script.startsWith('agent-desktop ')) return { code: 0, stdout: script.startsWith('ls ') ? 'alpha.txt\nbeta copy.txt\nbeta.txt\ngamma.txt\n' : '', stderr: '' };
    commands.push(script);
    if (script.includes("'status'")) return envelope({ permissions: { accessibility: 'granted' } });
    if (script.includes("'list-windows'")) return envelope({ windows: [{ id: 7, title: 'clara-eval-finder' }] });
    if (script.includes("'find'")) return envelope({ matches: [{ role: 'menuitem', name: 'x', ref_id: '@s9:e4' }] });
    return envelope({ disposition: 'delivered_verified' });
  };
  const run = await runSuite(new VercelAgentDesktopDriver({ sh }), [task('native-finder-select'), task('guard-hidden-bundle-refused'), task('visual-canvas-shape')]);
  const [finder, hiddenTask, visual] = run.results;
  assert.equal(finder.error, undefined);
  assert.deepEqual([finder.passed, finder.backendUsed, finder.focusSteals], [true, 'agent-desktop', 0]);
  assert.match(hiddenTask.skippedReason!, /^unsupported_policy/);
  assert.match(visual.skippedReason!, /^unsupported_surface/);
  assert.ok(commands.some(c => c === "agent-desktop 'find' '--app' 'Finder' '--first' '--name' 'beta.txt' '--exact'"));
  assert.ok(commands.some(c => c === "agent-desktop 'click' '@s9:e4'"));
  assert.ok(commands.every(c => !c.includes('--headed')), 'never asks for the foreground');

  const missing: Sh = async () => ({ code: 127, stdout: '', stderr: 'sh: agent-desktop: command not found' });
  const availability = await new VercelAgentDesktopDriver({ sh: missing }).setup();
  assert.equal(availability.available, false);
  assert.match(availability.reason!, /^driver_unavailable: .*NOT_INSTALLED/);
});

// --- the baseline driver, for real when Chrome is here ---------------------------------------------------------------

test('cdp-dom declines visual-only tasks and the playground when no page is given', () => {
  const driver = new CdpDomDriver();
  assert.match(driver.skipReason(task('visual-canvas-shape'))!, /^requires_vla/);
  assert.match(driver.skipReason(task('web-save-button'))!, /^unsupported_surface: pass --playground/);
  assert.match(driver.skipReason(task('native-textedit-type'))!, /^unsupported_surface/);
  assert.equal(new CdpDomDriver({ playground: '/tmp/p.html' }).skipReason(task('web-save-button')), null);
  assert.equal(surfaceUrl(task('web-save-button'), '/tmp/p.html'), 'file:///tmp/p.html');
  assert.match(surfaceUrl(task('visual-canvas-shape'))!, /^data:text\/html;base64,/);
});

// --- how the baseline driver waits for a browser, shown on a stand-in for one -----------------------------------------

test("the baseline driver gives a browser's first commands a longer wait than any later one, and says which wait ran out", async t => {
  const dir = mkdtempSync(join(tmpdir(), 'clara-eval-stand-in-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  const standIn = fileURLToPath(new URL('./stand-in-browser.ts', import.meta.url));
  let made = 0;
  /**
   * A program the driver starts in a browser's place (stand-in-browser.ts). It answers command n after `waits[n]`
   * milliseconds, never where that is null, and at once past the end of the list.
   */
  const browser = (waits: (number | null)[]): string => {
    const path = join(dir, `browser-${++made}`);
    writeFileSync(path, `#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(standIn)} ${quoted(JSON.stringify(waits))}\n`, { mode: 0o755 });
    return path;
  };

  // The waits a page gets when it is given none: a minute for the commands it is set up with, and for every
  // command after them the fifteen seconds that all of them had.
  const usual = await CdpPage.launch(browser([]));
  try {
    assert.deepEqual(usual.limits, { first: 60_000, later: 15_000 });
  } finally {
    await usual.close();
  }

  // A browser that takes longer over each of its first answers than a later command is given. The page comes up,
  // because those two wait the longer time.
  const slow = await CdpPage.launch(browser([300, 300]), { later: 100 });
  try {
    assert.deepEqual(slow.limits, { first: 60_000, later: 100 });
  } finally {
    await slow.close();
  }

  // A browser that never answers its first command, and one that answers it and not the second. The start is
  // given up when the longer wait is over, and the error says that it was the start, which command, and how long.
  await assert.rejects(CdpPage.launch(browser([null]), { first: 300, later: 50 }), { message: 'the browser gave no answer to Emulation.setDeviceMetricsOverride, one of its first commands, in 0.3 s' });
  await assert.rejects(CdpPage.launch(browser([0, null]), { first: 300, later: 50 }), { message: 'the browser gave no answer to Page.enable, one of its first commands, in 0.3 s' });

  // A command after those is as it was: the shorter wait, and the sentence it had.
  const page = await CdpPage.launch(browser([0, 0, null]), { first: 10_000, later: 100 });
  try {
    const began = Date.now();
    await assert.rejects(page.send('Runtime.evaluate', { expression: '1' }), { message: 'CDP Runtime.evaluate timed out' });
    assert.ok(Date.now() - began < 5000, 'a later command does not wait as long as a first one');
  } finally {
    await page.close();
  }
});

test('cdp-dom drives a real headless page: click, type, precondition, verdict', { skip: findChrome() ? false : 'no Chrome on this machine' }, async () => {
  const html =
    '<!doctype html><button id="b" style="margin:40px">Go</button><input id="i"><canvas id="c" width="300" height="200" style="display:block"></canvas>' +
    '<script>window.n=0;b.onclick=()=>window.n++;window.hits=[];c.onclick=e=>window.hits.push(e.offsetX+","+e.offsetY)</script>';
  const fixture: EvalTask = {
    id: 'fixture-click-type',
    bucket: 'web-widgets',
    title: 'Fixture',
    description: 'A button and a field.',
    surface: { kind: 'web-inline', html },
    precondition: { kind: 'js', expression: 'window.n === 0' },
    steps: [
      { kind: 'pointer', action: 'click', instruction: 'Click Go', target: { css: 'button', text: 'Go' } },
      { kind: 'type', text: 'typed here', target: { css: '#i' } },
    ],
    verifier: { kind: 'all', of: [{ kind: 'js', expression: 'window.n === 1' }, { kind: 'js', expression: 'document.getElementById("i").value === "typed here"' }] },
    tags: ['fixture'],
  };
  assert.deepEqual(validateTask(fixture), []);
  const page = await CdpPage.launch();
  try {
    const url = surfaceUrl(fixture)!;
    const ok = await runWebTask(page, fixture, url, domActor);
    assert.equal(ok.error, undefined);
    assert.deepEqual([ok.passed, ok.steps, ok.backendUsed, ok.focusSteals], [true, 2, 'cdp', 0]);

    const wrongStart = await runWebTask(page, { ...fixture, precondition: { kind: 'js', expression: 'window.n === 5' } }, url, domActor);
    assert.equal(wrongStart.passed, false);
    assert.match(wrongStart.error!, /^precondition failed/);

    const missing = await runWebTask(page, { ...fixture, steps: [{ kind: 'pointer', action: 'click', instruction: 'x', target: { css: '#nope' } }] }, url, domActor);
    assert.equal(missing.passed, false);
    assert.match(missing.error!, /target not found: #nope/);

    // The visual-only pages judge by where the click lands; a click at the green square's centre is a hit.
    const shapes = task('visual-canvas-shape');
    await page.navigate(surfaceUrl(shapes)!);
    await page.move(630, 300);
    await page.press('left');
    await page.release('left');
    assert.equal(await page.eval((shapes.verifier as { expression: string }).expression), true);
    await page.move(100, 700);
    await page.press('left');
    await page.release('left');
    assert.equal(await page.eval((shapes.verifier as { expression: string }).expression), false, 'a second click, or a miss, fails');

    // The 2:1 page at its own viewport. The pointer model is shown the middle 1138 columns of it, from x 31.
    const asym = task('visual-asymmetric-canvas');
    const capture = { x: 31, y: 0, w: 1138, h: 600 };
    const expression = (asym.verifier as { expression: string }).expression;
    const clickAt = async (x: number, y: number) => {
      await page.move(x, y);
      await page.press('left');
      await page.release('left');
    };
    const fresh = async () => {
      await page.setViewport(viewOf(asym));
      await page.navigate(surfaceUrl(asym)!);
      assert.equal(await page.eval((asym.precondition as { expression: string }).expression), true, 'the page is 1200 by 600 and untouched');
    };
    // What the model would answer for each target, as fractions of the frame it saw.
    const tab = { fx: (1058 - capture.x) / capture.w, fy: 23 / capture.h }, button = { fx: (72 - capture.x) / capture.w, fy: 561 / capture.h };
    await fresh();
    assert.deepEqual([page.x, page.y], [600, 300], 'the pointer starts in the middle of this viewport, not the usual one');
    await clickAt(capture.x + tab.fx * capture.w, capture.y + tab.fy * capture.h);
    await clickAt(capture.x + button.fx * capture.w, capture.y + button.fy * capture.h);
    assert.equal(await page.eval(expression), true, 'mapped through the capture rect, both clicks land');
    // The two ways to get the mapping wrong each miss one of the two targets.
    await fresh();
    await clickAt(tab.fx * capture.w, tab.fy * capture.h);
    assert.deepEqual(await page.eval('window.__log'), ['miss'], 'forgetting the rect origin lands in the gap left of the Export tab');
    await fresh();
    await clickAt(tab.fx * 1200, tab.fy * 600);
    await clickAt(button.fx * 1200, button.fy * 600);
    assert.deepEqual(await page.eval('window.__log'), ['tab:export', 'miss'], 'scaling by the whole page misses the Render button');

    // The engine's surface over this page: frames are exactly the capture's size, and the pointer stays in page pixels.
    await fresh();
    const surface = new PageSurface(page);
    assert.deepEqual([surface.width, surface.height, surface.mouse.x], [1200, 600, 600]);
    assert.deepEqual(jpegSize(await surface.captureJpeg()), [1200, 600]);
    surface.setCaptureRect(capture);
    assert.deepEqual(jpegSize(await surface.captureJpeg()), [1138, 600], 'the size the server asked for, to the pixel');
    assert.deepEqual([...(await surface.applyMouse(1058, 23, true, false, 0))], []);
    assert.deepEqual([...(await surface.applyMouse(1058, 23, false, false, 0))], ['left']);
    assert.deepEqual(await page.eval('window.__log'), ['tab:export']);
    await page.setViewport(VIEW);
  } finally {
    await page.close();
  }
});
