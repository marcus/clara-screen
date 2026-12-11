import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadRuns, renderReport } from '../report/generate-html.ts';
import { SUITE, tasksInBucket } from '../tasks/suite.ts';
import { BUCKETS, validateSuite, validateTask } from '../tasks/types.ts';
import type { EvalTask } from '../tasks/types.ts';
import { CdpDomDriver, CdpPage, domActor, findChrome, runWebTask, surfaceUrl } from './drivers/cdp-dom.ts';
import { ClaraScreenCliDriver, findInTree, parseAxTree } from './drivers/clara-screen-cli.ts';
import type { ExecResult, Sh } from './drivers/clara-screen-cli.ts';
import { DexterCdpDriver } from './drivers/dexter-cdp.ts';
import { flattenText, VercelAgentDesktopDriver } from './drivers/vercel-agent-desktop.ts';
import { compareRuns, runSuite } from './run.ts';
import { isRunSummary, median, skipped, summarize, totalsOf } from './types.ts';
import type { EvalDriver, EvalTaskResult, RunSummary } from './types.ts';

const task = (id: string): EvalTask => SUITE.find(t => t.id === id)!;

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

test('the suite has 22 valid tasks across the five buckets', () => {
  assert.deepEqual(validateSuite(SUITE), []);
  assert.equal(SUITE.length, 22);
  const counts = Object.fromEntries(BUCKETS.map(b => [b, tasksInBucket(b).length]));
  assert.deepEqual(counts, { 'web-widgets': 12, 'native-appkit': 4, 'electron-hybrid': 2, 'visual-only': 2, guardrails: 2 });
  assert.equal(new Set(SUITE.map(t => t.id)).size, 22);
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
  assert.ok(JSON.stringify(task('guard-background-no-focus-steal').verifier).includes('"focus-steals","max":0'));
  assert.deepEqual(task('guard-hidden-bundle-refused').policy, { hiddenBundles: ['com.marcus.clara-screen-test'] });
  assert.ok(JSON.stringify(task('guard-hidden-bundle-refused').verifier).includes('hidden_app'));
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
  assert.deepEqual([run.totals.total, run.totals.attempted, run.totals.failed, run.totals.skipped], [22, 0, 0, 22]);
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
    assert.ok(!/[—–]/.test(back), 'no em or en dashes');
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
    const isHidden = hidden.includes('com.marcus.clara-screen-test');
    switch (req.op) {
      case 'hello':
        return reply({ ok: true, grants: { ax: true, screen: true }, capabilities: options.vla ? { vla: true } : {} });
      case 'windows':
        return reply({ ok: true, windows: isHidden ? [] : [{ window: 41, bundle: 'com.marcus.clara-screen-test', title: 'Clara Screen Test', onscreen: true, minimized: false }] });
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

  const mac = fakeMac({ frontAfterAct: 'com.marcus.clara-screen-test', lsappinfo: 'long' });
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

test('accessibility tree lines and agent-desktop snapshots are read as the tools print them', () => {
  const lines = parseAxTree('e1 AXWindow "Doc"\n  e2 AXButton "Say \\"hi\\"" press\n  e3 AXTextArea value="x" focused\nnot a line\n');
  assert.deepEqual(lines.map(l => [l.ref, l.role, l.name]), [['e1', 'AXWindow', 'Doc'], ['e2', 'AXButton', 'Say \\"hi\\"'], ['e3', 'AXTextArea', '']]);
  assert.equal(findInTree(lines, { ax: { role: 'AXTextArea' } })!.ref, 'e3');
  assert.equal(findInTree(lines, { ax: { nameContains: 'hi' } })!.ref, 'e2');
  assert.equal(findInTree(lines, { ax: { role: 'AXButton', name: 'Doc' } }), undefined);
  assert.deepEqual(parseAxTree('e7 AXMenuItem "Duplicate" [cmd+d] cancel,press,pick disabled\ne8 AXStaticText "disabled"\n').map(l => l.disabled), [true, false]);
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
  } finally {
    await page.close();
  }
});
