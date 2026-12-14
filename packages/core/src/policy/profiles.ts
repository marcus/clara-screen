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
const OPERA = 'com.operasoftware.opera'

export const isChromiumBundle = (bundle: string): boolean => {
  const id = bundle.toLowerCase()
  return id.startsWith(OPERA) || CHROMIUM_BUNDLES.some(known => id === known.toLowerCase() || id.startsWith(`${known.toLowerCase()}.`))
}

/** Hidden unless the user says otherwise: a screenshot of one puts secrets into a model provider's logs. */
export const HIDDEN_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  'com.1password.1password': '1Password',
  'com.agilebits.onepassword7': '1Password 7',
  'com.apple.keychainaccess': 'Keychain Access',
  'com.apple.Passwords': 'Passwords',
  'com.apple.PassKit.PaymentAuthorizationUIExtension': 'Apple Pay sheet',
  'com.apple.AMSUIPaymentViewService': 'App Store payment sheet',
  'com.apple.Passbook': 'Wallet',
})
