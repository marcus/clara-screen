export type {
  AfterShot, Changed, ChangedLines, ChooseIntent, ClickIntent, DecideTargetInput, DecisionPick, DecisionScrollCheck, DecisionScrollChoice, DecisionTimings, DragIntent, Intent, IntentResult, IntentVerb, MenuIntent, OcrCandidate, OpenedWindow, RouteAttempt, RouteContext, RouteError, RouteErrorCode, RouteSkip, RouteStep,
  ScrollUntilIntent, SetFieldIntent, Strategy, TargetInput, TargetScope, TargetSpec, VlaControls,
} from './types.ts'
export { AUTO_ROUTES, INTENT_VERBS, STRATEGIES } from './types.ts'
export type { RouterOptions } from './router.ts'
export { IntentRouter, describeIntent, describeTarget, matchOcrLines } from './router.ts'
export type { AppLauncher, BatchGuardCheck, BatchGuardOptions, ClipboardRequest, ClipboardResult, AxElement, AxOptions, AxResult, DecideOptions, DecideResult, DriveEscalationReason, DriveOptions, DriveResult, DriveStepRecord, ExitDialog, ExitDialogs, LookOptions, LookResult, OpenRequest, OpenResult, PointInput, PolicyLeftOut, PolicyPreview, QuitRequest, QuitResult, ReadTextOptions, ReadTextResult, SessionActRequest, SessionHealth, SessionOptions, VerificationVisual, VlaRequest, WindowsFilter, WindowsWait, WindowsWaitResult } from './session.ts'
export { DesktopSession, SENSITIVE_BUNDLES, TEXT_COLUMNS, macLauncher } from './session.ts'
export type { NoteMark, NoteRequest, NoteResult } from './session-notes.ts'
export { MAX_NOTE_LABEL, MAX_NOTE_MARKS, MAX_NOTE_SECONDS, MAX_NOTE_TEXT, NOTE_KINDS } from './session-notes.ts'
export type { AddressProbe, HostRefusal, WebAddress } from './web-address.ts'
export { WEB_ADDRESS_MAX, machineAddresses, refuseHost, webAddress } from './web-address.ts'
// The launcher and its parts, for a host that hands the session a launcher of its own: `launchEnvironment` is what
// its commands are to be run with, `commandRunner` runs them so, and `createMacLauncher` is the launcher over a
// way to run commands.
export type { Ran, Run } from './session.ts'
export { commandRunner, createMacLauncher, launchEnvironment } from './session.ts'
