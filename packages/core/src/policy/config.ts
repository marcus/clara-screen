/**
 * The policy file. Read loosely so a hand edit cannot stop the service, but never loosely in the permissive
 * direction: an entry that cannot be understood falls to the stricter reading where one is sure to be stricter (an
 * app becomes `hidden`, a missing effect becomes `deny`, a restriction that cannot be read is kept, an app written
 * twice in two spellings keeps the stricter of its two rules) and is named in `warnings`.
 *
 * What has no stricter reading is the exception, and stops the file as `bad_config`: an app rule whose key cannot
 * be read. It names no app to be strict about, so read loosely it is the default instead of the rule that was
 * meant: `com.*.vault` hides nothing, and neither does `com.example.bank.`, the key of a family that lost its `*`.
 *
 * A key the file does not take stops it as `bad_config`: a misspelt rule has no stricter reading, only the
 * default. Read loosely, `defaultProfle` is the default profile and `bundels` hides nothing. A key that begins
 * with `$` or `_` is the writer's own, a note or an editor's schema, and is passed over. A file or a section that
 * is no object stops it the same way, and so does a protected host that cannot be read (`protectedHosts`): it
 * protects nothing, and read loosely nothing would say so.
 *
 * A key written twice in one object stops it too, at any depth (writtenTwice). The parser keeps the last of two and
 * says nothing, so a second `bundles` replaced the first, and an app the first one hid was open. Which of two was
 * meant cannot be told, and the stricter of two sections, two profiles or two lists is not a thing a reader could
 * check by eye. So neither is read. A key of the writer's own is no rule in the file or in a profile, and may be
 * written there as often as its writer likes.
 *
 * What would be read looser than it was written stops the file too:
 * - a key in the wrong place: a key of the profile inside `effects`, a class there that is none, and a key of the
 *   file inside a section. `idleOnlyForeground` inside `effects` restricted nothing, and `defaultProfile` inside
 *   `callers` was a caller nobody has. A key of the writer's own inside `effects` is passed over, as in a profile,
 *   and may be written there as often as its writer likes.
 * - a built-in profile written again, stricter or looser: the built-in was the one that applied.
 * - a profile that cannot be read, and a reference to a profile that is not there: it fell to `readonly`, which
 *   lets a caller look, and a profile of the file's own may deny that.
 * - a preference that is not `true` or `false`: `systemChrome` written `"false"` stayed on.
 * - a `version` that is not this reader's, and a file that holds `null`.
 * - a caller or a tier bound by a name that is empty, has a `*` or has a space at an end: it matched nobody.
 * - an app given a profile's name where its access goes: a caller written among the apps.
 * - a class written as a name among the apps: a rule for a class in the wrong place, and an app that nobody has.
 *
 * A warning names keys alone, each cut as a stop cuts it, and a file is read with twenty at most and a count of
 * the rest: they ride every answer that lists them.
 *
 * Among the profiles a key of the writer's own that holds no object is a note: it is passed over, with a warning.
 * It is looked at, so it is not one of the places above where such a key may be written twice.
 *
 * A stop names keys and places, and nothing that stands there: text that is no JSON is named by its line and
 * column, and a protected host by its place in the list.
 *
 * Every one of those stops goes through one function (`unreadable` in parsePolicyConfig), so whether such a file
 * stops or loads without the part and with a warning is decided in one place.
 *
 * Also reads the legacy screen-control.json format, `{ apps: Record<bundle, 'drive' | 'look' | 'hidden'> }`.
 */
import { ScreenRefusal, refuseUnknownKeys } from '../types.ts'
import { protectedHost } from './hosts.ts'
import { ACTION_CLASSES, BUILTIN_PROFILES, BUNDLE_ACCESS, DEFAULT_PROFILE, EFFECTS, bundleKeyProblem, bundlePattern, hiddenDefaultsUnder, insideHiddenDefaults, stricter, unlikelyBundleId } from './profiles.ts'
import type { ActionClass, BundleAccess, Effect, PolicyConfig, RiskProfile } from './types.ts'

export const POLICY_CONFIG_VERSION = 1

export interface ParsedPolicyConfig {
  /** Every field present, safe to hand to PolicyEngine. `protectedHosts` is there only when the file protects a host. */
  config: Required<Omit<PolicyConfig, 'protectedHosts'>> & Pick<PolicyConfig, 'protectedHosts'>
  warnings: string[]
  /** The input was a legacy screen-control.json; save the config to finish the migration. */
  migrated: boolean
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const entries = (v: unknown): [string, unknown][] => isObject(v) ? Object.entries(v) : []
const FILE_KEYS = ['version', 'defaultProfile', 'systemChrome', 'bundles', 'callers', 'trustTiers', 'profiles', 'protectedHosts', 'apps']
const PROFILE_KEYS = ['name', 'description', 'effects', 'idleOnlyForeground']
/** A key of the writer's own, never a rule: a note such as `_comment` or `$comment`, or the `$schema` an editor reads. */
const ownKey = (key: string): boolean => key.startsWith('$') || key.startsWith('_')
/** What is told of a part of the file that cannot be read: the sentence, and what a refusal would carry beside it. */
type Unreadable = (message: string, detail?: Record<string, unknown>) => void
/** Names a key the file does not take, with the one plainly meant. A key of the writer's own is passed over. */
function fileKeys(what: string, value: Record<string, unknown>, accepted: readonly string[], unreadable: Unreadable): void {
  try { refuseUnknownKeys(what, Object.fromEntries(Object.entries(value).filter(([key]) => !ownKey(key))), accepted) } catch (error) {
    if (!(error instanceof ScreenRefusal)) throw error
    unreadable(error.message, error.detail)
  }
}
/**
 * The first key that the text of a policy file writes twice in one object, at any depth, with the keys it stands
 * under and the lines of the two. `text` is JSON that the parser has read, so no grammar is checked here: a string
 * is passed over whole, and inside an object a string is a key where it follows `{` or `,`. A key is compared as the
 * parser reads it, by reading its own token with the parser. So two spellings of one key are one key (a letter and
 * its escape, `/` and its escape), and two keys that the parser keeps apart are two (another case).
 *
 * `unread` says of a key, by the keys it stands under and itself, that the file reads neither it nor what stands
 * under it. Written twice, such a key stops nothing.
 *
 * A text that is no JSON does not come here. The pass would end on one all the same: a text that is not closed is
 * passed over to the end.
 */
function writtenTwice(text: string, unread: (path: (string | number)[]) => boolean): { key: string; under: (string | number)[]; lines: [number, number] } | undefined {
  // One entry for each object or list that is open: the keys an object has had and where each began, the key or the
  // place in the list whose value is being read, and whether a string that comes now is a key.
  const open: { keys?: Map<string, number>; name: string; index: number; key: boolean }[] = []
  const line = (offset: number): number => text.slice(0, offset).split('\n').length
  for (let i = 0; i < text.length; i++) {
    const c = text[i], top = open.at(-1)
    if (c === '"') {
      const start = i
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++
      if (!top?.keys || !top.key) continue
      const key: string = JSON.parse(text.slice(start, i + 1))
      const first = top.keys.get(key)
      top.name = key
      top.key = false
      if (first === undefined) { top.keys.set(key, start); continue }
      const path = open.map(entry => entry.keys ? entry.name : entry.index)
      if (!unread(path)) return { key, under: path.slice(0, -1), lines: [line(first), line(start)] }
    } else if (c === '{') open.push({ keys: new Map(), name: '', index: 0, key: true })
    else if (c === '[') open.push({ name: '', index: 0, key: false })
    else if (c === '}' || c === ']') open.pop()
    else if (c === ',' && top) { if (top.keys) top.key = true; else top.index++ }
  }
  return undefined
}
/** Whether a key stands where the file reads nothing: a key of the writer's own in the file, in a profile or in its `effects`, or anything under one. */
const unreadKey = (path: (string | number)[]): boolean => {
  const own = (name: string | number | undefined): boolean => typeof name === 'string' && ownKey(name)
  return own(path[0]) || (path[0] === 'profiles' && (own(path[2]) || (path[2] === 'effects' && own(path[3]))))
}
/** The most keys of the place of a key that a message names: the file's own sections are four deep. */
const PLACE_KEYS = 4
/** The most warnings a file is read with: they ride every answer that lists them. The rest are counted. */
const MAX_WARNINGS = 20
/** A few names in a sentence: all of up to three, else the first three and how many more there are. */
const some = (names: readonly string[]): string => names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ')
/** What a value is, for a sentence that does not repeat it. A file holds the first six: the last is for what an embedder hands over. */
const kind = (value: unknown): string => value === null ? 'null' : Array.isArray(value) ? 'a list' : typeof value === 'object' ? 'an object' : typeof value === 'string' ? 'a text' : typeof value === 'number' ? 'a number' : typeof value === 'boolean' ? 'true or false' : typeof value

/** Accepts a parsed object or the file's text. Unreadable text throws `bad_config`: guessing would drop every rule. */
export function parsePolicyConfig(input: unknown): ParsedPolicyConfig {
  let raw = input
  if (typeof input === 'string') {
    try { raw = JSON.parse(input) } catch (error) {
      // The parser's own sentence can quote the text around the place, and a short text whole, so none of it is
      // passed on. Where the text goes wrong is said when the parser gives a position, as it does for most slips
      // and not for a word where a value goes. A text that ends too soon goes wrong at its end. The position is
      // read at the end of the sentence alone, where nothing of the text stands.
      const told = error instanceof Error ? error.message : ''
      const offset = told === 'Unexpected end of JSON input' ? input.length : Number(/ JSON at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(told)?.[1] ?? NaN)
      const before = Number.isInteger(offset) && offset <= input.length ? input.slice(0, offset).split('\n') : undefined
      const where = before ? `it goes wrong at line ${before.length} column ${before.at(-1)!.length + 1}${offset === input.length ? ', where the text ends' : ''}` : 'the parser names no place for it'
      throw new ScreenRefusal('bad_config', `the policy file is not valid JSON: ${where}`)
    }
  }
  const warnings: string[] = []
  const cut = (text: string): string => text.length > 40 ? `${text.slice(0, 40)}...` : text
  const shown = (value: unknown): string => cut(JSON.stringify(value))
  // A part of the file that cannot be read and has no stricter reading: a key the file does not take, a file or a
  // section that is no object, an app rule whose key names no app. The file stops. Every such stop is made here,
  // and each caller goes on as it would have to if this returned, by leaving the part out. So whether a file like
  // that stops or loads without the part is this one line: the other answer is `warnings.push(message)`.
  const unreadable: Unreadable = (message, detail) => { throw new ScreenRefusal('bad_config', message, detail ? { detail } : {}) }
  const file = isObject(raw) ? raw : {}
  // A file or a section that is something else has no rules to read, and no stricter reading: taken as empty, a
  // list of apps to hide hid none of them. A file that holds `null` is one of them. No file at all is given as
  // nothing, and reads as the defaults. What the file holds in its place is named by its kind and not repeated.
  if (raw !== undefined && !isObject(raw) && (raw !== null || typeof input === 'string')) unreadable(`the policy file is an object, not ${kind(raw)}`)
  // A key written twice in one object: only the last was read. Seen in the text alone, so a file given as an object
  // has none. The message names keys, each cut as `shown` cuts, and nothing a key holds.
  const twice = typeof input === 'string' ? writtenTwice(input, unreadKey) : undefined
  if (twice) {
    const under = twice.under.slice(0, PLACE_KEYS), more = twice.under.length > PLACE_KEYS
    const where = under.length ? ` in ${under.map(shown).join(' > ')}${more ? ' > ...' : ''}` : ''
    const [first, second] = twice.lines
    unreadable(`the policy file writes ${shown(twice.key)} twice${where}, on ${first === second ? `line ${first}` : `lines ${first} and ${second}`}: only the last would be read. Write it once`, {
      reason: 'key_twice', key: cut(twice.key), in: under.map(name => typeof name === 'string' ? cut(name) : name), lines: twice.lines,
    })
  }
  for (const name of ['bundles', 'callers', 'trustTiers', 'profiles', 'apps']) {
    if (file[name] !== undefined && file[name] !== null && !isObject(file[name])) unreadable(`${name} in the policy file is an object, not ${kind(file[name])}`)
  }
  const migrated = isObject(file.apps) && file.version === undefined
  fileKeys('the policy file', file, FILE_KEYS, unreadable)
  // A key of the file written inside a section, a brace too late. Read as a name there, it is an app, a caller or a
  // profile that nobody has, and the key that was meant keeps its default: `defaultProfile` inside `callers` bound
  // a caller of that name, and the default profile stayed as it was.
  for (const section of ['bundles', 'apps', 'callers', 'trustTiers', 'profiles']) {
    const stray = entries(file[section]).map(([key]) => key).find(key => FILE_KEYS.includes(key))
    if (stray !== undefined) unreadable(`${section} in the policy file holds ${stray}, which is a key of the file: it goes beside ${section}, not in it`)
  }
  // A file written for another reader is not read by this one's rules.
  if (file.version !== undefined && file.version !== POLICY_CONFIG_VERSION) unreadable(`version in the policy file is ${POLICY_CONFIG_VERSION} or is left out: a file written for another reader is not read by this one's rules`)

  const profiles: Record<string, RiskProfile> = {}
  for (const [name, value] of entries(file.profiles)) {
    // A built-in name written again was dropped, and the built-in applied: written stricter, the session ran looser
    // than the file. A profile that cannot be read was dropped too, and what named it fell to `readonly`.
    if (Object.hasOwn(BUILTIN_PROFILES, name)) { unreadable(`profiles in the policy file holds ${name}, which is a built-in profile: a built-in is not written again. Give yours another name`); continue }
    // A key of the writer's own that holds no object is a note among the profiles: passed over, and said. It is
    // never read looser. No profile's name begins so, and what names it names a profile that is not there, which
    // stops the file. An object under such a key reads like a profile, and stops as a name that cannot be read.
    if (ownKey(name) && !isObject(value)) { warnings.push(`profiles: ${cut(name)} is a key of your own that holds no profile; passing it over`); continue }
    if (!NAME.test(name)) { unreadable(`profile ${shown(name)} cannot be read: a profile's name is up to 128 letters, digits, ".", "_", ":", "/" and "-", and starts with a letter or digit`); continue }
    if (!isObject(value)) { unreadable(`profile ${cut(name)} in the policy file is an object, not ${kind(value)}`); continue }
    if (value.name !== undefined && value.name !== name) { unreadable(`profile ${cut(name)} has another name inside: its name is its key, and name is left out or says the same`); continue }
    fileKeys(`profile ${name}`, value, PROFILE_KEYS, unreadable)
    // `effects` takes the classes and nothing else. A key of the profile written there, a brace too late, was passed
    // over: `idleOnlyForeground` inside `effects` left the foreground open while the person is active. So was a
    // class that is none, such as `clipboard.write` beside `clipboard`. A key of the writer's own is still passed
    // over: no class begins with `$` or `_`, and a class that is there only as a note is a class left out, denied.
    if (isObject(value.effects)) {
      const stray = Object.keys(value.effects).find(key => PROFILE_KEYS.includes(key))
      if (stray !== undefined) unreadable(`effects of profile ${cut(name)} holds ${stray}, which is a key of the profile: it goes beside effects, not in it`)
      fileKeys(`effects of profile ${cut(name)}`, value.effects, ACTION_CLASSES, unreadable)
    }
    const effects = {} as Record<ActionClass, Effect>
    for (const c of ACTION_CLASSES) {
      const effect = isObject(value.effects) ? value.effects[c] : undefined
      if (c === 'clipboard' && effect === undefined) continue // Pre-clipboard profiles deny implicitly.
      if (EFFECTS.includes(effect as Effect)) effects[c] = effect as Effect
      else { effects[c] = 'deny'; warnings.push(`profile ${cut(name)}: ${c} has no valid effect, so it is denied`) }
    }
    // A restriction that is there and cannot be read is kept: "yes" was read as off, and nothing was said.
    const idle = value.idleOnlyForeground ?? false
    if (typeof idle !== 'boolean') warnings.push(`profile ${cut(name)}: idleOnlyForeground is true or false; keeping the foreground for when the user is idle`)
    profiles[name] = {
      name, effects,
      ...(typeof value.description === 'string' ? { description: value.description } : {}),
      ...(idle !== false ? { idleOnlyForeground: true } : {}),
    }
  }
  const known = (name: unknown): name is string => typeof name === 'string' && (Object.hasOwn(BUILTIN_PROFILES, name) || Object.hasOwn(profiles, name))
  // A reference that names no profile stops the file. It fell to `readonly`, which lets a caller look, and a
  // profile of the file's own may deny that: no reading of it is sure to be the stricter one.
  const profileRef = (what: string, name: unknown): string => {
    if (known(name)) return name
    const own = Object.keys(profiles)
    const there = `${[...Object.keys(BUILTIN_PROFILES), ...own.slice(0, 8).map(cut)].join(', ')}${own.length > 8 ? ` and ${own.length - 8} more` : ''}`
    unreadable(`${what} ${typeof name === 'string' ? 'names a profile that is not there' : `takes the name of a profile, not ${kind(name)}`}. The profiles are ${there}`)
    return 'readonly'
  }

  const bundles: Record<string, BundleAccess> = {}
  // Bundle ids compare without regard to case, so one app can be written twice. How each is spelled in `bundles`,
  // by the section it came from.
  const spelled = { apps: new Map<string, string>(), bundles: new Map<string, string>() }
  // Legacy `apps` first, so a current `bundles` entry for the same app wins.
  for (const section of ['apps', 'bundles'] as const) for (const [bundle, value] of entries(file[section])) {
    // A class written among the apps is a rule for a class in the wrong place. Read as an app, it is one that nobody
    // has, and nothing said so: `"act.sensitive": "prompt"` here put no act to a person.
    if ((ACTION_CLASSES as readonly string[]).includes(bundle)) { unreadable(`${section} in the policy file holds ${bundle}, which is a class: a class is given allow, prompt or deny in the effects of a profile, and an app is named by its bundle id`); continue }
    const pattern = bundlePattern(bundle), problem = bundleKeyProblem(bundle)
    // The engine refuses the same key. Dropped with a warning, a rule meant to hide an app would leave it open.
    if (!pattern || problem) { unreadable(`app rule ${shown(bundle)} cannot be read: ${problem}`); continue }
    // A profile's name where an access goes is a caller written among the apps. Hidden as an app that nobody has,
    // it left the caller on the default profile.
    if (!BUNDLE_ACCESS.includes(value as BundleAccess) && known(value)) { unreadable(`app ${shown(bundle)} is given the name of a profile where drive, look, prompt or hidden goes: a caller is bound to a profile in callers`); continue }
    let access: BundleAccess = 'hidden'
    if (BUNDLE_ACCESS.includes(value as BundleAccess)) access = value as BundleAccess
    else warnings.push(`app ${cut(bundle)} has an access that is not drive, look, prompt or hidden; hiding it`)
    // Read, and unlikely to be the id that was meant: the rule then never applies, and nothing else would say so.
    const unlikely = unlikelyBundleId(bundle)
    if (unlikely) warnings.push(`app ${cut(bundle)} ${unlikely}. The rule applies only to ${pattern.family ? 'apps whose id begins' : 'an app whose id is'} exactly so`)
    // Kept as written, and said: the engine and the helper both ask the built-in list first.
    if (access !== 'hidden' && insideHiddenDefaults(pattern)) warnings.push(`app ${cut(bundle)} stays hidden: it is on the built-in hidden list, which no rule opens`)
    // A family that reaches past the list decides for the other apps it names. The ones on the list are named, so
    // that `com.apple.Passwords*: drive` is not taken to have opened Passwords.
    const under = access !== 'hidden' ? hiddenDefaultsUnder(pattern) : []
    if (under.length) warnings.push(`app ${cut(bundle)} does not open ${some(under)}: ${under.length > 1 ? 'they are' : 'it is'} on the built-in hidden list, which no rule opens`)
    const key = bundle.toLowerCase(), twin = spelled[section].get(key)
    if (twin !== undefined) {
      // Twice in one section. The last one read used to win, and a save sorts the keys, so the answer could change.
      bundles[twin] = stricter(bundles[twin]!, access)
      warnings.push(`app ${cut(bundle)} is also written ${cut(twin)}; keeping the stricter of the two rules, ${bundles[twin]}`)
      continue
    }
    const legacy = section === 'bundles' ? spelled.apps.get(key) : undefined
    if (legacy !== undefined) delete bundles[legacy]
    bundles[bundle] = access
    spelled[section].set(key, bundle)
  }

  // A caller and a tier are bound by their whole names. An empty name, one with a `*` and one with a space at an
  // end are names nobody has, so the binding applied to no one and said nothing: `"*": "readonly"` bound no caller.
  const bindings = (what: string, value: unknown): Record<string, string> => {
    for (const [key] of entries(value)) {
      const forAll = 'The profile for every caller is defaultProfile'
      const slip = !key ? `an empty name, which none has. ${forAll}` : key.includes('*') ? `${shown(key)}: a ${what} is bound by its whole name, and a * stands for nothing there. ${forAll}` : key !== key.trim() ? `${shown(key)}, a name that begins or ends with a space` : undefined
      if (slip) unreadable(`the policy file binds a ${what} by ${slip}`)
    }
    const out: Record<string, string> = {}
    for (const [key, name] of entries(value)) if (key) out[key] = profileRef(`${what} ${cut(key)}`, name)
    return out
  }

  // A list of hosts, each one readable: one that is not names no host to keep an agent from.
  if (file.protectedHosts !== undefined && file.protectedHosts !== null && !Array.isArray(file.protectedHosts)) unreadable(`protectedHosts in the policy file is a list, not ${kind(file.protectedHosts)}`)
  const protectedHosts: string[] = []
  for (const [index, entry] of (Array.isArray(file.protectedHosts) ? file.protectedHosts : []).entries()) {
    let read
    // Named by its place in the list, and by what is wrong with it: what the entry holds is not repeated.
    try { read = protectedHost(entry, `entry ${index + 1} of protectedHosts in the policy file`) } catch (error) { unreadable(error instanceof Error ? error.message : String(error)); continue }
    if (!protectedHosts.includes(read.entry)) protectedHosts.push(read.entry)
  }

  // A preference: on unless the file says `false`. Anything but `true` or `false` was read as on, so `"false"`, 0
  // and `"off"` left it on, with a word that only an agent reads.
  if (file.systemChrome !== undefined && typeof file.systemChrome !== 'boolean') unreadable(`systemChrome in the policy file is true or false, not ${kind(file.systemChrome)}`)
  const systemChrome = file.systemChrome !== false

  // Each warning names keys alone, so it is short. How many there are is the file's to choose.
  if (warnings.length > MAX_WARNINGS) warnings.splice(MAX_WARNINGS, Infinity, `and ${warnings.length - MAX_WARNINGS} more`)
  return {
    config: {
      defaultProfile: file.defaultProfile === undefined ? DEFAULT_PROFILE : profileRef('defaultProfile', file.defaultProfile),
      bundles, callers: bindings('caller', file.callers), trustTiers: bindings('trust tier', file.trustTiers), profiles, systemChrome,
      ...(protectedHosts.length ? { protectedHosts } : {}),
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
    // Left out of a file that protects none, so a file written before the key reads as it did.
    ...(config.protectedHosts?.length ? { protectedHosts: [...new Set(config.protectedHosts)].sort((a, b) => a.localeCompare(b)) } : {}),
  }, null, 2) + '\n'
}
