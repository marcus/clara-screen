/** The built-in risk profiles and the apps hidden unless the user opens them. */
import type { ActionClass, BundleAccess, Effect, RiskProfile } from './types.ts'

export const ACTION_CLASSES: readonly ActionClass[] = ['observe.metadata', 'observe.ax', 'observe.pixels', 'act.background', 'act.foreground', 'act.sensitive', 'clipboard']
export const EFFECTS: readonly Effect[] = ['allow', 'prompt', 'deny']
export const BUNDLE_ACCESS: readonly BundleAccess[] = ['drive', 'look', 'hidden', 'prompt']

export const isActClass = (c: ActionClass): boolean => c.startsWith('act.')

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
 * Hidden unless the user says otherwise: a screenshot of one puts secrets into a model provider's logs. A key is a
 * bundle id, or a vendor's whole family as an id prefix ending in `*`. The helper holds the same list
 * (native/Sources/ScreenCore/AppRules.swift) for clients that say nothing; a test keeps the two equal.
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
 */
export function bundlePattern(rule: string): { text: string; family: boolean } | undefined {
  const star = rule.indexOf('*')
  if (star < 0) return { text: rule.toLowerCase(), family: false }
  return star > 0 && star === rule.length - 1 ? { text: rule.slice(0, -1).toLowerCase(), family: true } : undefined
}
