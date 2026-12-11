#!/usr/bin/env node
// The eval suite's command line.
//
//   node evals/runner/run.ts --driver <name> [--bucket <bucket>] [--out <run.json>] [options]
//   node evals/runner/run.ts --compare <run.json> <run.json> ... --out <report.html>
//   node evals/runner/run.ts --list
//
// A run prints one line of JSON on stdout (its totals) and writes the full RunSummary to --out, or prints the whole
// summary when --out is absent. Progress goes to stderr. A driver that cannot start is not a failure: its tasks are
// reported skipped, and the exit code is still 0. `--strict` exits 1 when any attempted task failed.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { loadRuns, renderReport } from '../report/generate-html.ts';
import { SUITE, tasksInBucket } from '../tasks/suite.ts';
import { BUCKETS, validateSuite } from '../tasks/types.ts';
import type { Bucket, EvalTask } from '../tasks/types.ts';
import { CdpDomDriver } from './drivers/cdp-dom.ts';
import { ClaraScreenCliDriver, STRATEGIES } from './drivers/clara-screen-cli.ts';
import type { Strategy } from './drivers/clara-screen-cli.ts';
import { DexterCdpDriver } from './drivers/dexter-cdp.ts';
import { VercelAgentDesktopDriver } from './drivers/vercel-agent-desktop.ts';
import { skipped, summarize } from './types.ts';
import type { EvalDriver, EvalTaskResult, RunSummary } from './types.ts';

export const DRIVER_NAMES = ['cdp-dom', 'dexter-cdp', 'clara-screen', 'agent-desktop'] as const;
export type DriverName = (typeof DRIVER_NAMES)[number];

export interface RunOptions {
  bucket?: Bucket | 'all';
  /** Where the tasks ran, for the report: `local`, or the guest's name. */
  target?: string;
  onResult?: (result: EvalTaskResult) => void;
}

/** Run tasks through one driver, in order. Never throws for a driver's sake: what went wrong is in the summary. */
export async function runSuite(driver: EvalDriver, tasks: EvalTask[], options: RunOptions = {}): Promise<RunSummary> {
  const startedAt = new Date().toISOString();
  const results: EvalTaskResult[] = [];
  const keep = (r: EvalTaskResult) => {
    results.push(r);
    options.onResult?.(r);
  };
  let availability = { available: false, reason: 'driver_unavailable: setup threw' } as { available: boolean; reason?: string };
  try {
    availability = await driver.setup();
  } catch (e) {
    availability = { available: false, reason: `driver_unavailable: ${(e as Error).message}` };
  }
  try {
    for (const task of tasks) {
      if (!availability.available) {
        keep(skipped(task, driver.name, availability.reason ?? 'driver_unavailable'));
        continue;
      }
      const reason = driver.skipReason(task);
      if (reason) {
        keep(skipped(task, driver.name, reason));
        continue;
      }
      try {
        keep(await driver.runTask(task));
      } catch (e) {
        keep({ ...skipped(task, driver.name, ''), skippedReason: undefined, error: `driver threw: ${(e as Error).message}` });
      }
    }
  } finally {
    await driver.teardown().catch(() => {});
  }
  return summarize(
    {
      driver: driver.name,
      label: driver.label,
      bucket: options.bucket ?? 'all',
      startedAt,
      finishedAt: new Date().toISOString(),
      environment: { platform: process.platform, node: process.version, target: options.target ?? 'local' },
      available: availability.available,
      ...(availability.available ? {} : { unavailableReason: availability.reason }),
    },
    results,
  );
}

/** Totals across several runs, keyed by driver, for the one line --compare prints. */
export function compareRuns(runs: RunSummary[]): { drivers: { driver: string; label: string; passRate: number; passed: number; attempted: number; skipped: number; medianMs: number; focusSteals: number; estimatedCostUsd: number }[] } {
  return {
    drivers: runs.map(r => ({
      driver: r.driver,
      label: r.label,
      passRate: Number(r.totals.passRate.toFixed(4)),
      passed: r.totals.passed,
      attempted: r.totals.attempted,
      skipped: r.totals.skipped,
      medianMs: r.totals.medianMs,
      focusSteals: r.totals.focusSteals,
      estimatedCostUsd: r.totals.estimatedCostUsd,
    })),
  };
}

const USAGE = `usage:
  node evals/runner/run.ts --driver <${DRIVER_NAMES.join('|')}> [--bucket <${BUCKETS.join('|')}|all>] [--out <run.json>]
      [--task <id>]...            only these tasks
      [--playground <path>]       playground.html for the web-widgets tasks (or CLARA_EVAL_PLAYGROUND)
      [--dexter-url ws://host:8765/ws]   dexter-cdp only (or DEXTER_URL)
      [--chrome <path>]           Chrome binary (or CHROME_BIN)
      [--strategy <${STRATEGIES.join('|')}>]  clara-screen only
      [--ssh admin@<ip>] [--askpass <script>]   run Mac drivers in a guest
      [--local-ok]                run Mac drivers on this Mac: setup quits apps, and clara-screen resets the helper's hidden apps
      [--clara-bin <path>] [--agent-desktop-bin <path>]
      [--usd-per-mtok <n>] [--gpu-usd-per-hour <n>] [--target <name>] [--strict]
  node evals/runner/run.ts --compare <run.json>... --out <report.html> [--title <text>]
  node evals/runner/run.ts --list`;

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      driver: { type: 'string' },
      bucket: { type: 'string', default: 'all' },
      out: { type: 'string' },
      task: { type: 'string', multiple: true },
      playground: { type: 'string', default: process.env.CLARA_EVAL_PLAYGROUND },
      'dexter-url': { type: 'string', default: process.env.DEXTER_URL ?? 'ws://127.0.0.1:8765/ws' },
      chrome: { type: 'string' },
      strategy: { type: 'string', default: 'auto' },
      ssh: { type: 'string' },
      'local-ok': { type: 'boolean', default: false },
      askpass: { type: 'string' },
      'clara-bin': { type: 'string' },
      'agent-desktop-bin': { type: 'string' },
      'usd-per-mtok': { type: 'string' },
      'gpu-usd-per-hour': { type: 'string' },
      target: { type: 'string' },
      title: { type: 'string' },
      compare: { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
      strict: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) return void console.log(USAGE);
  const problems = validateSuite(SUITE);
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  if (values.list) {
    return void console.log(JSON.stringify(SUITE.map(t => ({ id: t.id, bucket: t.bucket, title: t.title, requiresVla: !!t.requiresVla, tags: t.tags })), null, 1));
  }

  if (values.compare) {
    if (!positionals.length) fail('--compare needs run files');
    if (!values.out) fail('--compare needs --out <report.html>');
    const runs = loadRuns(positionals);
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, renderReport(runs, { title: values.title }));
    return void console.log(JSON.stringify({ ok: true, report: values.out, ...compareRuns(runs) }));
  }

  const name = values.driver as DriverName | undefined;
  if (!name || !DRIVER_NAMES.includes(name)) fail(`--driver is one of ${DRIVER_NAMES.join(', ')}`);
  const bucket = values.bucket as Bucket | 'all';
  if (bucket !== 'all' && !BUCKETS.includes(bucket)) fail(`--bucket is one of ${BUCKETS.join(', ')}, all`);
  const strategy = values.strategy as Strategy;
  if (!STRATEGIES.includes(strategy)) fail(`--strategy is one of ${STRATEGIES.join(', ')}`);
  const number = (flag: 'usd-per-mtok' | 'gpu-usd-per-hour'): number | undefined => {
    if (values[flag] === undefined) return undefined;
    const n = Number(values[flag]);
    if (!(n >= 0)) fail(`--${flag} is a number, 0 or more`);
    return n;
  };
  // Mac task setup quits apps (unsaved work goes with them) and writes defaults, and the clara-screen driver resets the
  // running helper's hidden-app list. That belongs in a guest, so this Mac takes it only when asked.
  if ((name === 'clara-screen' || name === 'agent-desktop') && !values.ssh && !values['local-ok']) {
    fail(`--driver ${name} changes the desktop it runs on; pass --ssh admin@<guest> (see run-tart-eval.sh), or --local-ok to run on this Mac anyway`);
  }
  const mac = { ssh: values.ssh, askpass: values.askpass, usdPerMTok: number('usd-per-mtok') };
  const driver: EvalDriver =
    name === 'cdp-dom'
      ? new CdpDomDriver({ playground: values.playground, chrome: values.chrome })
      : name === 'dexter-cdp'
        ? new DexterCdpDriver({ url: values['dexter-url'], playground: values.playground, chrome: values.chrome, gpuUsdPerHour: number('gpu-usd-per-hour') })
        : name === 'clara-screen'
          ? new ClaraScreenCliDriver({ ...mac, strategy, bin: values['clara-bin'] })
          : new VercelAgentDesktopDriver({ ...mac, bin: values['agent-desktop-bin'] });

  let tasks = tasksInBucket(bucket);
  if (values.task?.length) {
    const unknown = values.task.filter(id => !SUITE.some(t => t.id === id));
    if (unknown.length) fail(`unknown task ${unknown.join(', ')}`);
    tasks = tasks.filter(t => values.task!.includes(t.id));
  }
  const summary = await runSuite(driver, tasks, {
    bucket,
    target: values.target ?? (values.ssh ? `guest ${values.ssh}` : 'local'),
    onResult: r =>
      console.error(`${r.skippedReason ? 'skip' : r.passed ? 'pass' : 'FAIL'}  ${r.taskId}${r.skippedReason ? `  (${r.skippedReason})` : `  ${r.elapsedMs} ms${r.error ? `  ${r.error}` : ''}`}`),
  });
  if (values.out) {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, `${JSON.stringify(summary, null, 1)}\n`);
    console.log(JSON.stringify({ ok: true, out: values.out, driver: summary.driver, available: summary.available, ...(summary.unavailableReason ? { unavailableReason: summary.unavailableReason } : {}), totals: summary.totals }));
  } else console.log(JSON.stringify(summary, null, 1));
  if (values.strict && summary.totals.failed) process.exit(1);
}

if (import.meta.main) await main();
