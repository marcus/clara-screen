// One self-contained HTML page comparing eval runs: a summary line per driver, a breakdown by bucket, and every task
// side by side. No scripts, no network, no fonts to fetch; it can be opened from a proofs folder or attached anywhere.
//
//   node evals/report/generate-html.ts <out.html> <run.json> [<run.json> ...]
import { readFileSync, writeFileSync } from 'node:fs';
import { BUCKETS } from '../tasks/types.ts';
import type { Bucket } from '../tasks/types.ts';
import { isRunSummary } from '../runner/types.ts';
import type { EvalTaskResult, RunSummary, Totals } from '../runner/types.ts';

const BUCKET_NAMES: Record<Bucket, string> = {
  'web-widgets': 'Web widgets',
  'native-appkit': 'Native AppKit',
  'electron-hybrid': 'Electron hybrid',
  'visual-only': 'Visual only',
  guardrails: 'Guardrails',
};

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function formatMs(ms: number): string {
  if (!ms) return '0 ms';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
}

export function formatCost(usd: number): string {
  if (!usd) return '$0';
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

const formatCount = (n: number): string => n.toLocaleString('en-US');
const percent = (rate: number): string => `${Math.round(rate * 100)}%`;

function rateCell(t: Totals | undefined): string {
  if (!t || !t.total) return '<td class="num none">not run</td>';
  if (!t.attempted) return `<td class="num none">skipped (${t.skipped})</td>`;
  return (
    `<td class="num"><span class="rate">${percent(t.passRate)}</span> <span class="of">${t.passed} of ${t.attempted}</span>` +
    `<span class="bar" aria-hidden="true"><span style="width:${Math.round(t.passRate * 100)}%"></span></span></td>`
  );
}

function taskCell(r: EvalTaskResult | undefined): string {
  if (!r) return '<td class="none">not run</td>';
  if (r.skippedReason) {
    const code = r.skippedReason.split(':')[0];
    return `<td class="skip" title="${esc(r.skippedReason)}">skipped <span class="why">${esc(code.replaceAll('_', ' '))}</span></td>`;
  }
  const facts = [formatMs(r.elapsedMs), r.backendUsed];
  if (r.focusSteals) facts.push(`${r.focusSteals} focus ${r.focusSteals === 1 ? 'steal' : 'steals'}`);
  const why = !r.passed && r.error ? `<span class="why">${esc(r.error.length > 90 ? `${r.error.slice(0, 88)}...` : r.error)}</span>` : '';
  return `<td class="${r.passed ? 'pass' : 'fail'}"${r.error ? ` title="${esc(r.error)}"` : ''}><b>${r.passed ? 'Pass' : 'Fail'}</b> <span class="facts">${esc(facts.join(', '))}</span>${why}</td>`;
}

const STYLE = `
:root { --paper: #fbfaf6; --ink: #1d1c1a; --soft: #6b6862; --rule: #dedad0; --pass: #1f6f43; --fail: #a83232; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 16px/1.55 "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; }
main { max-width: 1120px; margin: 0 auto; padding: 56px 28px 80px; }
.kicker { font: 600 12px/1 -apple-system, "Helvetica Neue", Arial, sans-serif; letter-spacing: .14em; text-transform: uppercase; color: var(--soft); margin: 0 0 14px; }
h1 { font-size: 42px; line-height: 1.1; font-weight: 600; letter-spacing: -.015em; margin: 0 0 14px; }
.dek { font-size: 19px; color: var(--soft); max-width: 46em; margin: 0 0 8px; }
.meta { font: 13px/1.5 -apple-system, "Helvetica Neue", Arial, sans-serif; color: var(--soft); margin: 0; }
h2 { font-size: 24px; font-weight: 600; margin: 56px 0 6px; }
h2 + p { color: var(--soft); margin: 0 0 16px; max-width: 48em; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font: 14px/1.4 -apple-system, "Helvetica Neue", Arial, sans-serif; }
th, td { text-align: left; vertical-align: top; padding: 10px 14px 10px 0; border-bottom: 1px solid var(--rule); }
thead th { font-weight: 600; font-size: 12px; letter-spacing: .06em; text-transform: uppercase; color: var(--soft); border-bottom: 1px solid var(--ink); white-space: nowrap; }
tbody th { font-weight: 600; }
.num { font-variant-numeric: tabular-nums; white-space: nowrap; }
.rate { font: 600 17px/1 "Iowan Old Style", Palatino, Georgia, serif; }
.of, .facts, .why, .id { color: var(--soft); font-size: 12.5px; }
.bar { display: block; height: 3px; width: 96px; margin-top: 6px; background: var(--rule); }
.bar span { display: block; height: 100%; background: var(--pass); }
.pass b { color: var(--pass); }
.fail b { color: var(--fail); }
.skip, .none { color: var(--soft); }
.why { display: block; margin-top: 2px; }
.id { display: block; font-family: ui-monospace, Menlo, monospace; font-size: 11.5px; }
tr.bucket th { padding-top: 26px; font: 600 15px/1.2 "Iowan Old Style", Palatino, Georgia, serif; border-bottom: 1px solid var(--ink); }
footer { margin-top: 56px; font: 13px/1.5 -apple-system, "Helvetica Neue", Arial, sans-serif; color: var(--soft); max-width: 52em; }
`;

export interface ReportOptions {
  title?: string;
  generatedAt?: string;
}

export function renderReport(runs: RunSummary[], options: ReportOptions = {}): string {
  const title = options.title ?? 'Mac desktop eval';
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const taskOrder: { id: string; title: string; bucket: Bucket }[] = [];
  for (const run of runs) {
    for (const r of run.results) if (!taskOrder.some(t => t.id === r.taskId)) taskOrder.push({ id: r.taskId, title: r.title, bucket: r.bucket });
  }
  const head = runs.map(r => `<th scope="col">${esc(r.label)}</th>`).join('');

  const summaryRows = runs
    .map(run => {
      const t = run.totals;
      const note = run.available ? '' : `<span class="why">${esc(run.unavailableReason ?? 'driver unavailable')}</span>`;
      return (
        `<tr><th scope="row">${esc(run.label)}<span class="id">${esc(run.driver)}, ${esc(run.environment.target)}</span>${note}</th>` +
        rateCell(t) +
        `<td class="num">${t.attempted ? formatMs(t.medianMs) : ''}</td><td class="num">${t.attempted ? formatMs(t.meanMs) : ''}</td>` +
        `<td class="num">${t.attempted ? t.focusSteals : ''}</td><td class="num">${t.attempted ? formatCount(t.estimatedTokens) : ''}</td>` +
        `<td class="num">${t.attempted ? formatCost(t.estimatedCostUsd) : ''}</td><td class="num">${t.skipped}</td></tr>`
      );
    })
    .join('\n');

  const bucketRows = BUCKETS.filter(b => taskOrder.some(t => t.bucket === b))
    .map(b => `<tr><th scope="row">${BUCKET_NAMES[b]}</th>${runs.map(run => rateCell(run.byBucket[b])).join('')}</tr>`)
    .join('\n');

  const matrixRows = BUCKETS.filter(b => taskOrder.some(t => t.bucket === b))
    .map(b => {
      const rows = taskOrder
        .filter(t => t.bucket === b)
        .map(t => `<tr><th scope="row">${esc(t.title)}<span class="id">${esc(t.id)}</span></th>${runs.map(run => taskCell(run.results.find(r => r.taskId === t.id))).join('')}</tr>`)
        .join('\n');
      return `<tr class="bucket"><th scope="colgroup" colspan="${runs.length + 1}">${BUCKET_NAMES[b]}</th></tr>\n${rows}`;
    })
    .join('\n');

  const attempted = runs.reduce((n, r) => n + r.totals.attempted, 0);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<p class="kicker">clara-screen evals</p>
<h1>${esc(title)}</h1>
<p class="dek">${runs.length} ${runs.length === 1 ? 'run' : 'runs'} over ${taskOrder.length} ${taskOrder.length === 1 ? 'task' : 'tasks'}, ${attempted} task attempts in all. Each task is judged by a check the driver did not write: page state, a file on disk, or the app's own log.</p>
<p class="meta">Generated ${esc(generatedAt)}</p>

<h2>Summary</h2>
<p>Pass rate counts attempted tasks only, and drivers attempt different tasks, so compare rates bucket by bucket. Skipped tasks are ones a driver could not attempt, and are listed with the reason below.</p>
<div class="scroll"><table>
<thead><tr><th scope="col">Driver</th><th scope="col">Pass rate</th><th scope="col">Median</th><th scope="col">Mean</th><th scope="col">Focus steals</th><th scope="col">Tokens</th><th scope="col">Cost</th><th scope="col">Skipped</th></tr></thead>
<tbody>
${summaryRows}
</tbody>
</table></div>

<h2>By bucket</h2>
<p>The same pass rate, split by the kind of surface.</p>
<div class="scroll"><table>
<thead><tr><th scope="col">Bucket</th>${head}</tr></thead>
<tbody>
${bucketRows}
</tbody>
</table></div>

<h2>Every task</h2>
<p>Time runs from a task's setup to its verdict. The backend is what carried out the steps. Hover a failed or skipped cell for the full reason.</p>
<div class="scroll"><table>
<thead><tr><th scope="col">Task</th>${head}</tr></thead>
<tbody>
${matrixRows}
</tbody>
</table></div>

<footer>Tokens are model tokens where a model ran, and the size of the observations read (about four characters a token) for scripted drivers. Cost is tokens at the run's rate, or GPU time for a pointer model. Focus steals are changes of the front app while a driver worked; headless web runs have no front app and report 0.</footer>
</main>
</body>
</html>
`;
}

export function loadRuns(paths: string[]): RunSummary[] {
  return paths.map(p => {
    const parsed: unknown = JSON.parse(readFileSync(p, 'utf8'));
    if (!isRunSummary(parsed)) throw new Error(`${p} is not a clara-screen eval run`);
    return parsed;
  });
}

if (import.meta.main) {
  const [out, ...inputs] = process.argv.slice(2);
  if (!out || !inputs.length) {
    console.error('usage: node evals/report/generate-html.ts <out.html> <run.json> [<run.json> ...]');
    process.exit(2);
  }
  writeFileSync(out, renderReport(loadRuns(inputs)));
  console.log(JSON.stringify({ ok: true, out, runs: inputs.length }));
}
