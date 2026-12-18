import type { Point, WindowInfo } from '../types.ts'

export const CONSENT_LABELS = Object.freeze({
  accept: Object.freeze(['Allow', 'Open', 'Continue', 'OK']),
  deny: Object.freeze(["Don't Allow", 'Deny', 'Not Now', 'Cancel']),
})

export interface ConsentIntent {
  action: 'list' | 'accept' | 'deny'
  /** Required when more than one privacy prompt is visible. */
  window?: number
}

export type ConsentResult = { windows: WindowInfo[] } | {
  /** True when the press was seen to land and the prompt closed. */
  ok: boolean
  /** The accept button was pressed and the prompt closed after it. False for a denial and for an unverified press. */
  accepted: boolean
  /** The prompt is gone. A prompt still up is a refusal, never a result. */
  closed: true
  /** Whether the press itself was seen to land. False when only the prompt's closing was seen (`reason`). */
  verified: boolean
  /** `closed_unverified`: the real pointer was sent, nothing showed that it pressed the button, and the prompt then closed. A person, a timeout or the press may have closed it. */
  reason?: 'closed_unverified'
  pressed: { label: string; at: Point }
  methodUsed: string
  app?: string
  window: number
  sent: boolean
}

/** Compare a whole label. In particular, "Don't Allow" never matches "Allow". */
export const consentLabel = (label: string): string => label.trim().replace(/\s+/gu, ' ').replaceAll('’', "'").toLowerCase()
