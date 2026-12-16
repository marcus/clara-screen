import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

// packages/cli/src in a checkout or Resources/cli, dist/cli/src in an npm package.
const bundle = new URL('../../../skills/clara-screen/', import.meta.url)
/**
 * The files of the skill, each with its own receipt. SKILL.md keeps the receipt it always had, so a copy installed
 * before reference.md existed is still known as managed. The skill is installed as one: a local edit to either file
 * skips the harness, and nothing is written there.
 */
const FILES = [
  { name: 'SKILL.md', receipt: '.clara-screen.sha256' },
  { name: 'reference.md', receipt: '.clara-screen-reference.sha256' },
] as const
export const HARNESSES = ['claude', 'codex', 'cursor', 'agents'] as const
type Harness = typeof HARNESSES[number]
interface Options {
  home: string
  harnesses?: Harness[]
  all?: boolean
  list?: boolean
  dryRun?: boolean
  force?: boolean
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const inspect = (path: string) => lstatSync(path, { throwIfNoEntry: false })

function destination(root: string) {
  const skills = join(root, 'skills'), dir = join(skills, 'clara-screen')
  return { root, skills, dir, path: join(dir, 'SKILL.md') }
}

// Create exclusively. Replace existing files atomically, without writing through links.
function save(path: string, data: Buffer | string, exists: boolean) {
  if (!exists) return writeFileSync(path, data, { flag: 'wx', mode: 0o600 })
  const temp = `${path}.${randomUUID()}`
  try {
    writeFileSync(temp, data, { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

function visit(target: ReturnType<typeof destination>, sources: readonly Buffer[], options: Options) {
  // Dotfile managers may link the harness itself. Use the checked physical
  // directory for every operation below it, keeping the public path in reports.
  if (inspect(target.root)?.isSymbolicLink()) {
    let home: string, resolved: string
    try {
      home = realpathSync.native(resolve(options.home))
      resolved = realpathSync.native(target.root)
    } catch {
      return { status: 'skipped', reason: 'Could not resolve the harness directory link' }
    }
    const rel = relative(home, resolved)
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      return { status: 'skipped', reason: 'Harness directory link must resolve inside home' }
    }
    target = destination(resolved)
  }
  const { root, skills, dir } = target
  for (const folder of [root, skills, dir]) {
    const entry = inspect(folder)
    if (entry && !entry.isDirectory()) return { status: 'skipped', reason: `Expected a directory without symlinks at ${folder}` }
  }

  // Judge every file before writing any. An old receipt alone must never authorize overwriting a local edit.
  const files = FILES.map((file, i) => {
    const path = join(dir, file.name), receipt = join(dir, file.receipt), source = sources[i]!
    const entry = inspect(path), marker = inspect(receipt)
    const regular = (!entry || entry.isFile()) && (!marker || marker.isFile())
    const current = regular && entry ? readFileSync(path) : undefined
    const saved = regular && marker ? readFileSync(receipt, 'utf8').trim() : undefined
    return { path, receipt, source, regular, exists: !!entry, hasReceipt: !!marker, current,
      same: !!current?.equals(source), managed: !!current && saved === digest(current) }
  })
  if (files.some(file => !file.regular)) return { status: 'skipped', reason: 'Expected regular files without symlinks' }
  const edited = files.some(file => file.current && !file.same && !file.managed)
  if (options.list) {
    if (files.every(file => file.same)) return { status: 'current' }
    return { status: edited ? 'modified' : !files[0]!.current ? 'missing' : 'outdated' }
  }
  if (files.every(file => file.same)) {
    // Repair a missing or stale receipt without rewriting an identical file.
    if (!options.dryRun) for (const file of files) if (!file.managed) save(file.receipt, digest(file.source) + '\n', file.hasReceipt)
    return { status: 'unchanged' }
  }
  if (edited && !options.force) return { status: 'skipped', reason: 'Local or edited skill. Use --force to replace it.' }
  const existed = files.some(file => file.exists)
  if (options.dryRun) return { status: existed ? 'would-update' : 'would-install' }

  mkdirSync(dir, { recursive: true })
  for (const file of files) {
    if (!file.same) save(file.path, file.source, file.exists)
    if (!file.same || !file.managed) save(file.receipt, digest(file.source) + '\n', file.hasReceipt)
  }
  return { status: existed ? 'updated' : 'installed' }
}

/** Listing defaults to all harnesses. Installation defaults to existing roots, then the shared agents directory. */
export function installSkill(options: Options) {
  const sources = FILES.map(file => readFileSync(new URL(file.name, bundle)))
  const root = (name: Harness) => resolve(options.home, `.${name}`)
  const selected = options.harnesses ?? (options.all || options.list ? HARNESSES : HARNESSES.filter(name => {
    const entry = inspect(root(name))
    return entry?.isDirectory() || entry?.isSymbolicLink()
  }))
  const targets = selected.length ? selected : ['agents'] as const
  const results = targets.map(harness => {
    const target = destination(root(harness))
    try {
      return { harness, path: target.path, ...visit(target, sources, options) }
    } catch (error) {
      return { harness, path: target.path, status: 'failed', reason: (error as Error).message }
    }
  })
  return { ok: results.every(r => r.status !== 'failed'), results }
}
