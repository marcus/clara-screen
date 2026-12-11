// Task schema for the Mac desktop eval suite. A task says what to do (steps a scripted driver can follow and an
// instruction a pointer model can follow) and how to judge it (a verifier the driver did not write).

export const BUCKETS = ['web-widgets', 'native-appkit', 'electron-hybrid', 'visual-only', 'guardrails'] as const;
export type Bucket = (typeof BUCKETS)[number];

/** Where a task runs. */
export type Surface =
  /** The Dexter playground page, loaded in headless Chrome. The file comes from `--playground`. */
  | { kind: 'web-playground' }
  /** A self-contained page carried by the task itself, loaded as a data URL. `viewport` is its size when it is not 1280 by 800. */
  | { kind: 'web-inline'; html: string; viewport?: { width: number; height: number } }
  /** A native AppKit app on a Mac or in the Tart guest. `windowTitle` picks one of its windows by a part of the title. */
  | { kind: 'mac-app'; bundleId: string; appName: string; windowTitle?: string }
  /** An Electron app: an AX tree of mixed quality over a Chromium renderer. */
  | { kind: 'electron'; bundleId: string; appName: string; windowTitle?: string };

/** How a driver that can read structure finds the thing a step is about. Pointer models use the instruction instead. */
export interface TargetHint {
  /** DOM surfaces: a CSS selector. */
  css?: string;
  /** DOM surfaces: with `css`, the first match whose trimmed text contains this. */
  text?: string;
  /** DOM surfaces: a point along the element's width (0 to 1) instead of its centre, for slider tracks. */
  fraction?: number;
  /** Mac surfaces: an accessibility role (`AXButton`) and a name, matched exactly or by `nameContains`. */
  ax?: { role?: string; name?: string; nameContains?: string };
}

export type PointerAction = 'click' | 'right-click' | 'drag' | 'scroll';

export type TaskStep =
  | {
      kind: 'pointer';
      action: PointerAction;
      /** What a pointer model is told, in the words a person would use. */
      instruction: string;
      target?: TargetHint;
      /** drag: where to release. scroll: the element that must come into view. */
      to?: TargetHint;
      /** How a pointer model's step ends: on button release, or on the model's own complete/impossible status. */
      endRule?: 'release' | 'status';
      timeoutMs?: number;
    }
  | { kind: 'type'; text: string; target?: TargetHint }
  | { kind: 'keys'; combo: string }
  | { kind: 'menu'; path: string[]; shortcut?: string }
  | { kind: 'wait'; ms: number };

export type VerifierSpec =
  /** A JavaScript expression evaluated in the page; truthy passes. */
  | { kind: 'js'; expression: string }
  /** The app's accessibility text, read after the steps, matches the pattern (a RegExp source). */
  | { kind: 'ax-text'; pattern: string; flags?: string }
  /** A shell command on the machine under test exits 0, and its stdout matches `expectStdout` when given. */
  | { kind: 'shell'; command: string; expectStdout?: string }
  /** The front app changed at most `max` times while the steps ran. */
  | { kind: 'focus-steals'; max: number }
  /** No step's reply named this effect. `no_effect` is the tool saying its input changed nothing: wrong for a step that did. */
  | { kind: 'effect'; never: string }
  /** Every step was refused with this error code, and the app was left out of the window list. */
  | { kind: 'refused'; errorCode: string }
  | { kind: 'all'; of: VerifierSpec[] };

export interface EvalTask {
  id: string;
  bucket: Bucket;
  title: string;
  description: string;
  surface: Surface;
  /** Shell commands run on the machine under test before the steps (seed files, open apps behind). */
  setup?: string[];
  /** Must hold before the steps, so a pass cannot come from the starting state. */
  precondition?: VerifierSpec;
  steps: TaskStep[];
  verifier: VerifierSpec;
  /** Policy the run is under. `hiddenBundles` are apps the user has hidden from agents. */
  policy?: { hiddenBundles?: string[] };
  /** Only a pixel-targeting backend can do this: nothing in the DOM or AX tree names the target. */
  requiresVla?: boolean;
  tags: string[];
}

const STEP_KINDS = ['pointer', 'type', 'keys', 'menu', 'wait'];
const POINTER_ACTIONS = ['click', 'right-click', 'drag', 'scroll'];
const WEB_SURFACES = ['web-playground', 'web-inline'];

function hintProblems(hint: TargetHint | undefined, where: string, web: boolean): string[] {
  if (!hint) return [];
  const out: string[] = [];
  if (web && !hint.css) out.push(`${where}: a web target needs css`);
  if (!web && !hint.ax) out.push(`${where}: a Mac target needs ax`);
  if (hint.ax && !hint.ax.name && !hint.ax.nameContains && !hint.ax.role) out.push(`${where}: ax needs a role or a name`);
  if (hint.fraction !== undefined && !(hint.fraction >= 0 && hint.fraction <= 1)) out.push(`${where}: fraction is 0 to 1`);
  return out;
}

function verifierProblems(v: VerifierSpec | undefined, where: string, web: boolean): string[] {
  if (!v || typeof v !== 'object') return [`${where}: missing`];
  switch (v.kind) {
    case 'js':
      if (!v.expression.trim()) return [`${where}: empty expression`];
      return web ? [] : [`${where}: js verifiers need a web surface`];
    case 'ax-text':
      try {
        new RegExp(v.pattern, v.flags);
      } catch (e) {
        return [`${where}: bad pattern (${(e as Error).message})`];
      }
      return web ? [`${where}: ax-text verifiers need a Mac surface`] : [];
    case 'shell': {
      const out = web ? [`${where}: shell verifiers need a Mac surface`] : [];
      if (!v.command.trim()) out.push(`${where}: empty command`);
      if (v.expectStdout !== undefined) {
        try {
          new RegExp(v.expectStdout);
        } catch (e) {
          out.push(`${where}: bad expectStdout (${(e as Error).message})`);
        }
      }
      return out;
    }
    case 'focus-steals':
      return Number.isInteger(v.max) && v.max >= 0 ? [] : [`${where}: max is a whole number, 0 or more`];
    case 'refused':
      return v.errorCode ? [] : [`${where}: missing errorCode`];
    case 'effect': {
      const out = web ? [`${where}: effect verifiers need a Mac surface`] : [];
      if (!v.never) out.push(`${where}: missing never`);
      return out;
    }
    case 'all':
      if (!v.of.length) return [`${where}: all needs at least one verifier`];
      return v.of.flatMap((inner, i) => verifierProblems(inner, `${where}.of[${i}]`, web));
    default:
      return [`${where}: unknown kind ${JSON.stringify((v as { kind?: unknown }).kind)}`];
  }
}

/** Everything wrong with one task, as sentences. Empty when the task is sound. */
export function validateTask(task: EvalTask): string[] {
  const out: string[] = [];
  const at = `task ${task.id || '(no id)'}`;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(task.id ?? '')) out.push(`${at}: id is lowercase words joined by hyphens`);
  if (!BUCKETS.includes(task.bucket)) out.push(`${at}: unknown bucket ${JSON.stringify(task.bucket)}`);
  if (!task.title?.trim()) out.push(`${at}: missing title`);
  if (!task.description?.trim()) out.push(`${at}: missing description`);
  if (!Array.isArray(task.tags) || !task.tags.length) out.push(`${at}: needs at least one tag`);
  const web = WEB_SURFACES.includes(task.surface?.kind);
  if (!task.surface) out.push(`${at}: missing surface`);
  else if (task.surface.kind === 'web-inline' && !task.surface.html.includes('<')) out.push(`${at}: inline surface has no markup`);
  else if (task.surface.kind === 'web-inline' && task.surface.viewport && !(Number.isInteger(task.surface.viewport.width) && Number.isInteger(task.surface.viewport.height) && task.surface.viewport.width >= 200 && task.surface.viewport.height >= 200)) {
    out.push(`${at}: viewport is whole pixels, 200 or more each way`);
  }
  else if (!web && !(task.surface as { bundleId?: string }).bundleId) out.push(`${at}: a Mac surface needs a bundleId`);
  if (web && task.setup?.length) out.push(`${at}: web tasks take no shell setup`);
  if (!Array.isArray(task.steps) || !task.steps.length) out.push(`${at}: needs at least one step`);
  (task.steps ?? []).forEach((step, i) => {
    const where = `${at} step ${i + 1}`;
    if (!STEP_KINDS.includes(step.kind)) return void out.push(`${where}: unknown kind ${JSON.stringify(step.kind)}`);
    if (step.kind === 'pointer') {
      if (!POINTER_ACTIONS.includes(step.action)) out.push(`${where}: unknown action ${JSON.stringify(step.action)}`);
      if (!step.instruction?.trim()) out.push(`${where}: a pointer step needs an instruction`);
      if (!task.requiresVla && !step.target) out.push(`${where}: needs a target unless the task requires a VLA`);
      if ((step.action === 'drag' || step.action === 'scroll') && !task.requiresVla && !step.to) out.push(`${where}: ${step.action} needs to`);
      out.push(...hintProblems(step.target, `${where} target`, web), ...hintProblems(step.to, `${where} to`, web));
    } else if (step.kind === 'type') {
      if (!step.text) out.push(`${where}: type needs text`);
      out.push(...hintProblems(step.target, `${where} target`, web));
    } else if (step.kind === 'keys') {
      if (!step.combo?.trim()) out.push(`${where}: keys needs a combo`);
    } else if (step.kind === 'menu') {
      if (!step.path?.length) out.push(`${where}: menu needs a path`);
    } else if (!(step.ms >= 0)) out.push(`${where}: wait needs ms`);
  });
  out.push(...verifierProblems(task.verifier, `${at} verifier`, web));
  if (task.precondition) out.push(...verifierProblems(task.precondition, `${at} precondition`, web));
  return out;
}

/** Problems across a whole suite: each task's own, plus duplicate ids. */
export function validateSuite(tasks: EvalTask[]): string[] {
  const out = tasks.flatMap(validateTask);
  const seen = new Set<string>();
  for (const t of tasks) {
    if (seen.has(t.id)) out.push(`task ${t.id}: duplicate id`);
    seen.add(t.id);
  }
  return out;
}
