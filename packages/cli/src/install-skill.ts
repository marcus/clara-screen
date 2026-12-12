import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

// packages/cli/src in a checkout or Resources/cli, dist/cli/src in an npm package.
const bundle = new URL('../../../skills/clara-screen/SKILL.md', import.meta.url)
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
  return { root, skills, dir, path: join(dir, 'SKILL.md'), receipt: join(dir, '.clara-screen.sha256') }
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

function visit(target: ReturnType<typeof destination>, source: Buffer, options: Options) {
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
  const { root, skills, dir, path, receipt } = target
  for (const folder of [root, skills, dir]) {
    const entry = inspect(folder)
    if (entry && !entry.isDirectory()) return { status: 'skipped', reason: `Expected a directory without symlinks at ${folder}` }
  }
  const file = inspect(path), marker = inspect(receipt)
  if ((file && !file.isFile()) || (marker && !marker.isFile())) {
    return { status: 'skipped', reason: 'Expected regular files without symlinks' }
  }

  // An old receipt alone must never authorize overwriting a local edit.
  const current = file && readFileSync(path)
  const saved = marker && readFileSync(receipt, 'utf8').trim()
  const managed = current && saved === digest(current)
  if (current?.equals(source)) {
    // Repair a missing or stale receipt without rewriting an identical SKILL.md.
    if (!managed && !options.list && !options.dryRun) save(receipt, digest(source) + '\n', !!marker)
    return { status: options.list ? 'current' : 'unchanged' }
  }
  if (options.list) return { status: !current ? 'missing' : managed ? 'outdated' : 'modified' }
  if (current && !managed && !options.force) return { status: 'skipped', reason: 'Local or edited skill. Use --force to replace it.' }
  if (options.dryRun) return { status: current ? 'would-update' : 'would-install' }

  mkdirSync(dir, { recursive: true })
  save(path, source, !!file)
  save(receipt, digest(source) + '\n', !!marker)
  return { status: current ? 'updated' : 'installed' }
}

/** Listing defaults to all harnesses. Installation defaults to existing roots, then the shared agents directory. */
export function installSkill(options: Options) {
  const source = readFileSync(bundle)
  const root = (name: Harness) => resolve(options.home, `.${name}`)
  const selected = options.harnesses ?? (options.all || options.list ? HARNESSES : HARNESSES.filter(name => {
    const entry = inspect(root(name))
    return entry?.isDirectory() || entry?.isSymbolicLink()
  }))
  const targets = selected.length ? selected : ['agents'] as const
  const results = targets.map(harness => {
    const target = destination(root(harness))
    try {
      return { harness, path: target.path, ...visit(target, source, options) }
    } catch (error) {
      return { harness, path: target.path, status: 'failed', reason: (error as Error).message }
    }
  })
  return { ok: results.every(r => r.status !== 'failed'), results }
}
