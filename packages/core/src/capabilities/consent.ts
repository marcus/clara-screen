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
  /** The requested button was pressed and the prompt closed. False for a denial. */
  accepted: boolean
  pressed: { label: string; at: Point }
  methodUsed: string
  app?: string
  window: number
  sent: boolean
}

/** Compare a whole label. In particular, "Don't Allow" never matches "Allow". */
export const consentLabel = (label: string): string => label.trim().replace(/\s+/gu, ' ').replaceAll('’', "'").toLowerCase()
