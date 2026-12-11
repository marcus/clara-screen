// What a driver is, what a run produces, and how runs are added up. Drivers differ in how they act; they all return
// the same EvalTaskResult, so any two runs can sit side by side in the report.
import { BUCKETS } from '../tasks/types.ts';
import type { Bucket, EvalTask } from '../tasks/types.ts';

export const RUN_SCHEMA = 'clara-screen-eval/1';

export interface EvalTaskResult {
  taskId: string;
  bucket: Bucket;
  title: string;
  /** The verifier held after the steps. False for skipped tasks. */
  passed: boolean;
  elapsedMs: number;
  /** Steps the driver carried out (not the number the task lists, when it stopped early). */
  steps: number;
  /** Times the front app changed because of the driver. Headless web runs have no front app and report 0. */
  focusSteals: number;
  /** Model tokens the run consumed, or would hand a model: observation text for scripted drivers. */
  estimatedTokens: number;
  estimatedCostUsd: number;
  /** The backend that did the work: `cdp`, `vla`, `ax`, `event`, `ax_menu`, `agent-desktop`, or several joined by +. */
  backendUsed: string;
  /** Why the task failed, when the driver knows. */
  error?: string;
  /** Set when the task was not attempted. Starts with a stable code: `unsupported_surface`, `requires_vla`, `driver_unavailable`, `vla_unavailable`, `app_not_installed`, `unsupported_policy`. */
  skippedReason?: string;
  /** Free-form numbers a driver wants kept: inference calls, frames, per-step outcomes. */
  detail?: Record<string, unknown>;
}

export interface Availability {
  available: boolean;
  /** Why not, starting with a stable code such as `driver_unavailable`. */
  reason?: string;
}

export interface EvalDriver {
  /** Stable name used on the command line and in file names. */
  readonly name: string;
  /** What the report calls this run. */
  readonly label: string;
  /** Connect, launch, health-check. An unavailable driver is not an error: its tasks are reported skipped. */
  setup(): Promise<Availability>;
  /** A reason this driver cannot attempt the task, or null when it can. */
  skipReason(task: EvalTask): string | null;
  runTask(task: EvalTask): Promise<EvalTaskResult>;
  teardown(): Promise<void>;
}

export interface Totals {
  total: number;
  attempted: number;
  passed: number;
  failed: number;
  skipped: number;
  /** passed / attempted, 0 when nothing was attempted. */
  passRate: number;
  /** Over attempted tasks only. */
  medianMs: number;
  meanMs: number;
  focusSteals: number;
  estimatedTokens: number;
  estimatedCostUsd: number;
}

export interface RunSummary {
  schema: typeof RUN_SCHEMA;
  driver: string;
  label: string;
  bucket: Bucket | 'all';
  startedAt: string;
  finishedAt: string;
  environment: { platform: string; node: string; target: string };
  /** False when the driver could not start; every task is then skipped. */
  available: boolean;
  unavailableReason?: string;
  totals: Totals;
  byBucket: Partial<Record<Bucket, Totals>>;
  results: EvalTaskResult[];
}

export function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function totalsOf(results: EvalTaskResult[]): Totals {
  const attempted = results.filter(r => !r.skippedReason);
  const passed = attempted.filter(r => r.passed).length;
  const times = attempted.map(r => r.elapsedMs);
  const sum = (f: (r: EvalTaskResult) => number) => results.reduce((n, r) => n + f(r), 0);
  return {
    total: results.length,
    attempted: attempted.length,
    passed,
    failed: attempted.length - passed,
    skipped: results.length - attempted.length,
    passRate: attempted.length ? passed / attempted.length : 0,
    medianMs: Math.round(median(times)),
    meanMs: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : 0,
    focusSteals: sum(r => r.focusSteals),
    estimatedTokens: sum(r => r.estimatedTokens),
    estimatedCostUsd: Number(sum(r => r.estimatedCostUsd).toFixed(6)),
  };
}

export function summarize(
  meta: Pick<RunSummary, 'driver' | 'label' | 'bucket' | 'startedAt' | 'finishedAt' | 'environment' | 'available' | 'unavailableReason'>,
  results: EvalTaskResult[],
): RunSummary {
  const byBucket: Partial<Record<Bucket, Totals>> = {};
  for (const b of BUCKETS) {
    const inBucket = results.filter(r => r.bucket === b);
    if (inBucket.length) byBucket[b] = totalsOf(inBucket);
  }
  return { schema: RUN_SCHEMA, ...meta, totals: totalsOf(results), byBucket, results };
}

export function skipped(task: EvalTask, backendUsed: string, reason: string): EvalTaskResult {
  return {
    taskId: task.id,
    bucket: task.bucket,
    title: task.title,
    passed: false,
    elapsedMs: 0,
    steps: 0,
    focusSteals: 0,
    estimatedTokens: 0,
    estimatedCostUsd: 0,
    backendUsed,
    skippedReason: reason,
  };
}

/** Roughly four characters to a token: the size of an observation as a model would be billed for reading it. */
export function tokensOfText(text: string): number {
  return Math.ceil(text.length / 4);
}

export function isRunSummary(v: unknown): v is RunSummary {
  const s = v as RunSummary;
  return !!s && s.schema === RUN_SCHEMA && typeof s.driver === 'string' && Array.isArray(s.results) && !!s.totals;
}
