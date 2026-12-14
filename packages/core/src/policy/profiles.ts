/** The built-in risk profiles, the apps hidden from every agent, and how the key of an app rule is read. */
import type { ActionClass, BundleAccess, Effect, RiskProfile } from './types.ts'

export const ACTION_CLASSES: readonly ActionClass[] = ['observe.metadata', 'observe.ax', 'observe.pixels', 'act.background', 'act.foreground', 'act.sensitive', 'clipboard']
export const EFFECTS: readonly Effect[] = ['allow', 'prompt', 'deny']
export const BUNDLE_ACCESS: readonly BundleAccess[] = ['drive', 'look', 'hidden', 'prompt']

export const isActClass = (c: ActionClass): boolean => c.startsWith('act.')

/** From the access that allows most to the one that allows least. */
const STRICTNESS: readonly BundleAccess[] = ['drive', 'prompt', 'look', 'hidden']
/** The stricter of two rules for one app, so that which was read first does not matter. */
export const stricter = (a: BundleAccess, b: BundleAccess): BundleAccess => STRICTNESS.indexOf(a) >= STRICTNESS.indexOf(b) ? a : b

export type BuiltinProfileName = 'readonly' | 'supervised' | 'concurrent' | 'unattended'
export const DEFAULT_PROFILE: BuiltinProfileName = 'concurrent'

const profile = (name: BuiltinProfileName, description: string, background: Effect, foreground: Effect, sensitive: Effect, idleOnlyForeground = false): RiskProfile => Object.freeze({
  name, description,
  effects: Object.freeze({ 'observe.metadata': 'allow', 'observe.ax': 'allow', 'observe.pixels': 'allow', 'act.background': background, 'act.foreground': foreground, 'act.sensitive': sensitive, clipboard: sensitive }),
  ...(idleOnlyForeground ? { idleOnlyForeground } : {}),
})

export const BUILTIN_PROFILES: Readonly<Record<BuiltinProfileName, RiskProfile>> = Object.freeze({
  readonly: profile('readonly', 'Observe only; every action is denied.', 'deny', 'deny', 'deny'),
  supervised: profile('supervised', 'Background actions allowed; foreground and sensitive actions need approval.', 'allow', 'prompt', 'prompt'),
  concurrent: profile('concurrent', 'Background actions allowed; foreground only while the user is idle; sensitive actions need approval.', 'allow', 'allow', 'prompt', true),
  unattended: profile('unattended', 'Everything not blocked by an app rule is allowed. For dedicated hosts and eval VMs.', 'allow', 'allow', 'allow'),
})

/**
 * Chromium-family browsers by bundle id; their beta, dev and canary builds add a suffix after a dot. A page served
 * over DevTools by a browser nobody can name is held to the strictest rule the policy has for any of these.
 */
export const CHROMIUM_BUNDLES: readonly string[] = Object.freeze([
  'org.chromium.Chromium', 'com.google.Chrome', 'com.microsoft.edgemac', 'com.brave.Browser', 'com.vivaldi.Vivaldi',
  'com.operasoftware.Opera', 'com.operasoftware.OperaGX', 'company.thebrowser.Browser',
])
/** What such a page goes by when no rule is stricter: the id every page had before browsers were identified. */
export const UNIDENTIFIED_BROWSER = 'org.chromium.Chromium'

/** Opera names its channels in the id itself, with no dot before them: OperaNext, OperaDeveloper, OperaGX. */
export const CHROMIUM_CHANNEL_PREFIXES = Object.freeze([...CHROMIUM_BUNDLES.map(bundle => bundle.toLowerCase() + '.'), 'com.operasoftware.opera'])

export const isChromiumBundle = (bundle: string): boolean => {
  const id = bundle.toLowerCase()
  return CHROMIUM_BUNDLES.some(known => id === known.toLowerCase()) || CHROMIUM_CHANNEL_PREFIXES.some(prefix => id.startsWith(prefix))
}

/**
 * Hidden from every agent: a screenshot of one puts secrets into a model provider's logs. A key is a bundle id, or
 * a vendor's whole family as an id prefix ending in `*`. No rule opens an app on this list. The helper holds the
 * same list (native/Sources/ScreenCore/AppRules.swift) and hides these apps whatever a client states, so core
 * answers as the helper will; a test keeps the two lists equal.
 */
export const HIDDEN_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  'com.1password.*': '1Password',
  'com.agilebits.*': '1Password 7 or earlier',
  'com.bitwarden.*': 'Bitwarden',
  'com.dashlane.*': 'Dashlane',
  'com.lastpass.*': 'LastPass',
  'com.yubico.*': 'YubiKey software',
  'com.apple.keychainaccess': 'Keychain Access',
  'com.apple.Passwords': 'Passwords',
  'com.apple.Passwords.MenuBarExtra': 'Passwords menu bar item',
  'com.apple.AuthenticationServices*': 'Passkey and sign-in sheet',
  'com.apple.PassKit.PaymentAuthorizationUIExtension': 'Apple Pay sheet',
  'com.apple.AMSUIPaymentViewService': 'App Store payment sheet',
  'com.apple.Passbook': 'Wallet',
  'com.apple.PassbookUIService': 'Wallet sheet',
})

/**
 * How the key of an app rule is read, here and in the helper: one bundle id, or every id that starts with the text
 * before a final `*` (`com.example.*`, `com.example.Notes*`). Lower-cased, because bundle ids compare without regard
 * to case. `undefined` for a `*` anywhere else or on its own: such a rule would match nothing and say nothing.
 * That final `*` is the only character with a meaning. Every other one names itself, `_` and `.` too: the text is
 * compared, never run as a pattern.
 */
export function bundlePattern(rule: string): { text: string; family: boolean } | undefined {
  const star = rule.indexOf('*')
  if (star < 0) return { text: rule.toLowerCase(), family: false }
  return star > 0 && star === rule.length - 1 ? { text: rule.slice(0, -1).toLowerCase(), family: true } : undefined
}

const BUILTIN = Object.keys(HIDDEN_DEFAULTS).map(rule => bundlePattern(rule)!)

/**
 * Whether every app a rule names is on the built-in hidden list. Such a rule decides nothing, whatever access it
 * gives. `com.apple.Passwords*` is not one: it also names apps the list does not.
 */
export function insideHiddenDefaults(rule: { text: string; family: boolean }): boolean {
  return BUILTIN.some(builtin => builtin.family ? rule.text.startsWith(builtin.text) : !rule.family && rule.text === builtin.text)
}

/**
 * The entries of the built-in hidden list that a family rule covers and cannot open, as the list writes them:
 * `com.apple.Passwords*` covers `com.apple.Passwords` and `com.apple.Passwords.MenuBarExtra`. The rule decides for
 * the other apps it names. None for a rule that names only apps on the list (insideHiddenDefaults).
 */
export function hiddenDefaultsUnder(rule: { text: string; family: boolean }): string[] {
  if (!rule.family || insideHiddenDefaults(rule)) return []
  return Object.keys(HIDDEN_DEFAULTS).filter((_, index) => BUILTIN[index]!.text.startsWith(rule.text))
}
