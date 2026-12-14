/**
 * The policy file. Read loosely so a hand edit cannot stop the service, but never loosely in the permissive
 * direction: an entry that cannot be understood falls to the stricter reading (an app becomes `hidden`, a profile
 * reference becomes `readonly`, a missing effect becomes `deny`) and is named in `warnings`.
 *
 * What has no stricter reading is the exception, and stops the file as `bad_config`: a key it does not take, a
 * section that is not an object, a file that is not one. Read loosely, each is the default instead of the rule that
 * was meant: `defaultProfle` is the default profile, and `bundels`, or a list of bundles, hides nothing. `$schema`
 * and a key that begins with `_` are the writer's own, and are passed over.
 *
 * Also reads the legacy screen-control.json format, `{ apps: Record<bundle, 'drive' | 'look' | 'hidden'> }`.
 */
import { ScreenRefusal, refuseUnknownKeys } from '../types.ts'
import { ACTION_CLASSES, BUILTIN_PROFILES, BUNDLE_ACCESS, DEFAULT_PROFILE, EFFECTS } from './profiles.ts'
import type { ActionClass, BundleAccess, Effect, PolicyConfig, RiskProfile } from './types.ts'

export const POLICY_CONFIG_VERSION = 1

export interface ParsedPolicyConfig {
  /** Every field present, safe to hand to PolicyEngine. */
  config: Required<PolicyConfig>
  warnings: string[]
  /** The input was a legacy screen-control.json; save the config to finish the migration. */
  migrated: boolean
}

const BUNDLE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const entries = (v: unknown): [string, unknown][] => isObject(v) ? Object.entries(v) : []
const FILE_KEYS = ['version', 'defaultProfile', 'systemChrome', 'bundles', 'callers', 'trustTiers', 'profiles', 'apps']
const PROFILE_KEYS = ['name', 'description', 'effects', 'idleOnlyForeground']
/** A key of the writer's own, never a rule: a note such as `_comment`, or the `$schema` an editor reads. */
const ownKey = (key: string): boolean => key === '$schema' || key.startsWith('_')
/** Stops the file at a key it does not take, with the one plainly meant. A key of the writer's own is passed over. */
function fileKeys(what: string, value: Record<string, unknown>, accepted: readonly string[]): void {
  try { refuseUnknownKeys(what, Object.fromEntries(Object.entries(value).filter(([key]) => !ownKey(key))), accepted) } catch (error) {
    if (!(error instanceof ScreenRefusal)) throw error
    throw new ScreenRefusal('bad_config', error.message, error.detail ? { detail: error.detail } : {})
  }
}

/** Accepts a parsed object or the file's text. Unreadable text throws `bad_config`: guessing would drop every rule. */
export function parsePolicyConfig(input: unknown): ParsedPolicyConfig {
  let raw = input
  if (typeof input === 'string') {
    try { raw = JSON.parse(input) } catch (error) {
      throw new ScreenRefusal('bad_config', `the policy file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const warnings: string[] = []
  const shown = (value: unknown): string => { const text = JSON.stringify(value); return text.length > 40 ? `${text.slice(0, 40)}...` : text }
  if (raw !== undefined && raw !== null && !isObject(raw)) throw new ScreenRefusal('bad_config', `the policy file is an object, not ${shown(raw)}`)
  const file = isObject(raw) ? raw : {}
  fileKeys('the policy file', file, FILE_KEYS)
  for (const name of ['bundles', 'callers', 'trustTiers', 'profiles', 'apps']) {
    if (file[name] !== undefined && file[name] !== null && !isObject(file[name])) throw new ScreenRefusal('bad_config', `${name} in the policy file is an object, not ${shown(file[name])}`)
  }
  const migrated = isObject(file.apps) && file.version === undefined

  const profiles: Record<string, RiskProfile> = {}
  for (const [name, value] of entries(file.profiles)) {
    const builtin = Object.hasOwn(BUILTIN_PROFILES, name)
    if (builtin || !NAME.test(name) || !isObject(value)) { warnings.push(`profile ${name} dropped: ${builtin ? 'built-in profiles cannot be redefined' : 'not a usable profile'}`); continue }
    fileKeys(`profile ${name}`, value, PROFILE_KEYS)
    // A restriction that is there and cannot be read is kept.
    const idle = value.idleOnlyForeground ?? false
    if (typeof idle !== 'boolean') warnings.push(`profile ${name}: idleOnlyForeground is true or false, not ${JSON.stringify(idle)}; keeping the foreground for when the user is idle`)
    const effects = {} as Record<ActionClass, Effect>
    for (const c of ACTION_CLASSES) {
      const effect = isObject(value.effects) ? value.effects[c] : undefined
      if (c === 'clipboard' && effect === undefined) continue // Pre-clipboard profiles deny implicitly.
      if (EFFECTS.includes(effect as Effect)) effects[c] = effect as Effect
      else { effects[c] = 'deny'; warnings.push(`profile ${name}: ${c} has no valid effect, so it is denied`) }
    }
    profiles[name] = {
      name, effects,
      ...(typeof value.description === 'string' ? { description: value.description } : {}),
      ...(idle !== false ? { idleOnlyForeground: true } : {}),
    }
  }
  const known = (name: unknown): name is string => typeof name === 'string' && (Object.hasOwn(BUILTIN_PROFILES, name) || Object.hasOwn(profiles, name))
  const profileRef = (what: string, name: unknown): string => {
    if (known(name)) return name
    warnings.push(`${what} names unknown profile ${String(name)}; using readonly`)
    return 'readonly'
  }

  const bundles: Record<string, BundleAccess> = {}
  // Legacy `apps` first, so a current `bundles` entry for the same app wins.
  for (const [bundle, access] of [...entries(file.apps), ...entries(file.bundles)]) {
    if (!BUNDLE.test(bundle)) { warnings.push(`app ${bundle} dropped: not a bundle id`); continue }
    if (BUNDLE_ACCESS.includes(access as BundleAccess)) bundles[bundle] = access as BundleAccess
    else { bundles[bundle] = 'hidden'; warnings.push(`app ${bundle} has unknown access ${String(access)}; hiding it`) }
  }

  const bindings = (what: string, value: unknown): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const [key, name] of entries(value)) if (key) out[key] = profileRef(`${what} ${key}`, name)
    return out
  }

  // A preference with a permissive default: only a plain `false` switches it off.
  const systemChrome = file.systemChrome !== false
  if (file.systemChrome !== undefined && typeof file.systemChrome !== 'boolean') warnings.push(`systemChrome is true or false, not ${JSON.stringify(file.systemChrome)}; leaving it on`)

  return {
    config: {
      defaultProfile: file.defaultProfile === undefined ? DEFAULT_PROFILE : profileRef('defaultProfile', file.defaultProfile),
      bundles, callers: bindings('caller', file.callers), trustTiers: bindings('trust tier', file.trustTiers), profiles, systemChrome,
    },
    warnings, migrated,
  }
}

/** The file's text: versioned, keys sorted so diffs stay small. */
export function serializePolicyConfig(config: PolicyConfig): string {
  const sorted = <T>(record: Record<string, T> | undefined): Record<string, T> => Object.fromEntries(Object.entries(record ?? {}).sort(([a], [b]) => a.localeCompare(b)))
  return JSON.stringify({
    version: POLICY_CONFIG_VERSION,
    defaultProfile: config.defaultProfile ?? DEFAULT_PROFILE,
    systemChrome: config.systemChrome !== false,
    bundles: sorted(config.bundles),
    callers: sorted(config.callers),
    trustTiers: sorted(config.trustTiers),
    profiles: sorted(config.profiles),
  }, null, 2) + '\n'
}
