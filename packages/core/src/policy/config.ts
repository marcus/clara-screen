/**
 * The policy file. Read loosely so a hand edit cannot stop the service, but never loosely in the permissive
 * direction: an entry that cannot be understood falls to the stricter reading (an app becomes `hidden`, a profile
 * reference becomes `readonly`, a missing effect becomes `deny`, an app written twice keeps the stricter of its two
 * rules) and is named in `warnings`.
 *
 * What has no stricter reading is the exception, and stops the file as `bad_config`: an app rule whose key cannot
 * be read. It names no app to be strict about, so read loosely it is the default instead of the rule that was
 * meant: `com.*.vault` hides nothing, and neither does `com.example.bank.`, which is no app's id.
 *
 * A key the file does not take stops it as `bad_config`: a misspelt rule has no stricter reading, only the
 * default. Read loosely, `defaultProfle` is the default profile and `bundels` hides nothing. A key that begins
 * with `$` or `_` is the writer's own, a note or an editor's schema, and is passed over.
 *
 * Also reads the legacy screen-control.json format, `{ apps: Record<bundle, 'drive' | 'look' | 'hidden'> }`.
 */
import { ScreenRefusal, refuseUnknownKeys } from '../types.ts'
import { ACTION_CLASSES, BUILTIN_PROFILES, BUNDLE_ACCESS, DEFAULT_PROFILE, EFFECTS, bundlePattern, hiddenDefaultsUnder, insideHiddenDefaults, stricter } from './profiles.ts'
import type { ActionClass, BundleAccess, Effect, PolicyConfig, RiskProfile } from './types.ts'

export const POLICY_CONFIG_VERSION = 1

export interface ParsedPolicyConfig {
  /** Every field present, safe to hand to PolicyEngine. */
  config: Required<PolicyConfig>
  warnings: string[]
  /** The input was a legacy screen-control.json; save the config to finish the migration. */
  migrated: boolean
}

/**
 * The key of an app rule: a bundle id, or the start of one followed by `*` for every app whose id starts with it.
 * ASCII letters, digits, `.`, `-` and `_` only, the first a letter or digit. That is the documented alphabet of a
 * bundle id and `_` besides, which macOS does not refuse and real ids carry. A letter outside ASCII is refused on
 * purpose: JS and Swift lower-case a few of them differently (a capital sigma at the end of a word), and a rule
 * has to read the same in core and in the helper.
 */
const BUNDLE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}\*?$/
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const entries = (v: unknown): [string, unknown][] => isObject(v) ? Object.entries(v) : []
const FILE_KEYS = ['version', 'defaultProfile', 'systemChrome', 'bundles', 'callers', 'trustTiers', 'profiles', 'apps']
const PROFILE_KEYS = ['name', 'description', 'effects', 'idleOnlyForeground']
/** A key of the writer's own, never a rule: a note such as `_comment` or `$comment`, or the `$schema` an editor reads. */
const ownKey = (key: string): boolean => key.startsWith('$') || key.startsWith('_')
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
  const file = isObject(raw) ? raw : {}
  // A file or a section that is something else has no rules to read, and no stricter reading: taken as empty, a
  // list of apps to hide hid none of them.
  if (raw !== undefined && raw !== null && !isObject(raw)) throw new ScreenRefusal('bad_config', `the policy file is an object, not ${shown(raw)}`)
  for (const name of ['bundles', 'callers', 'trustTiers', 'profiles', 'apps']) {
    if (file[name] !== undefined && file[name] !== null && !isObject(file[name])) throw new ScreenRefusal('bad_config', `${name} in the policy file is an object, not ${shown(file[name])}`)
  }
  const migrated = isObject(file.apps) && file.version === undefined
  fileKeys('the policy file', file, FILE_KEYS)

  const profiles: Record<string, RiskProfile> = {}
  for (const [name, value] of entries(file.profiles)) {
    const builtin = Object.hasOwn(BUILTIN_PROFILES, name)
    if (builtin || !NAME.test(name) || !isObject(value)) { warnings.push(`profile ${name} dropped: ${builtin ? 'built-in profiles cannot be redefined' : 'not a usable profile'}`); continue }
    fileKeys(`profile ${name}`, value, PROFILE_KEYS)
    const effects = {} as Record<ActionClass, Effect>
    for (const c of ACTION_CLASSES) {
      const effect = isObject(value.effects) ? value.effects[c] : undefined
      if (c === 'clipboard' && effect === undefined) continue // Pre-clipboard profiles deny implicitly.
      if (EFFECTS.includes(effect as Effect)) effects[c] = effect as Effect
      else { effects[c] = 'deny'; warnings.push(`profile ${name}: ${c} has no valid effect, so it is denied`) }
    }
    // A restriction that is there and cannot be read is kept: "yes" was read as off, and nothing was said.
    const idle = value.idleOnlyForeground ?? false
    if (typeof idle !== 'boolean') warnings.push(`profile ${name}: idleOnlyForeground is true or false, not ${JSON.stringify(idle)}; keeping the foreground for when the user is idle`)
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
  // Bundle ids compare without regard to case, so one app can be written twice. How each is spelled in `bundles`,
  // by the section it came from.
  const spelled = { apps: new Map<string, string>(), bundles: new Map<string, string>() }
  // Legacy `apps` first, so a current `bundles` entry for the same app wins.
  for (const section of ['apps', 'bundles'] as const) for (const [bundle, value] of entries(file[section])) {
    const pattern = bundlePattern(bundle)
    // The engine refuses the same key. Dropped with a warning, a rule meant to hide an app would leave it open.
    if (!pattern) throw new ScreenRefusal('bad_config', `app rule ${shown(bundle)} cannot be read: a * goes once, at the end of a bundle id`)
    if (!BUNDLE.test(bundle)) throw new ScreenRefusal('bad_config', `app rule ${shown(bundle)} cannot be read: a bundle id is up to 255 ASCII letters, digits, ".", "-" and "_", and starts with a letter or digit`)
    // Made of those characters and still no bundle id: two periods together, or the period left behind when a final
    // `*` is deleted. Such a key names no app, so read as it stands it is a rule that never applies, and nothing says so.
    if (bundle.includes('..')) throw new ScreenRefusal('bad_config', `app rule ${shown(bundle)} cannot be read: a bundle id has no ".." in it`)
    if (!pattern.family && bundle.endsWith('.')) throw new ScreenRefusal('bad_config', `app rule ${shown(bundle)} cannot be read: a bundle id does not end in "."; for every app whose id starts with it, end the key in "*"`)
    let access: BundleAccess = 'hidden'
    if (BUNDLE_ACCESS.includes(value as BundleAccess)) access = value as BundleAccess
    else warnings.push(`app ${bundle} has unknown access ${String(value)}; hiding it`)
    // Kept as written, and said: the engine and the helper both ask the built-in list first.
    if (access !== 'hidden' && insideHiddenDefaults(pattern)) warnings.push(`app ${bundle} stays hidden: it is on the built-in hidden list, which no rule opens`)
    // A family that reaches past the list decides for the other apps it names. The ones on the list are named, so
    // that `com.apple.Passwords*: drive` is not taken to have opened Passwords.
    const under = access !== 'hidden' ? hiddenDefaultsUnder(pattern) : []
    if (under.length) warnings.push(`app ${bundle} does not open ${under.join(', ')}: ${under.length > 1 ? 'they are' : 'it is'} on the built-in hidden list, which no rule opens`)
    const key = bundle.toLowerCase(), twin = spelled[section].get(key)
    if (twin !== undefined) {
      // Twice in one section. The last one read used to win, and a save sorts the keys, so the answer could change.
      bundles[twin] = stricter(bundles[twin]!, access)
      warnings.push(`app ${bundle} is also written ${twin}; keeping the stricter of the two rules, ${bundles[twin]}`)
      continue
    }
    const legacy = section === 'bundles' ? spelled.apps.get(key) : undefined
    if (legacy !== undefined) delete bundles[legacy]
    bundles[bundle] = access
    spelled[section].set(key, bundle)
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
