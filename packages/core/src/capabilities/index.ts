export { CONSENT_LABELS } from './consent.ts'
export type { ConsentIntent, ConsentResult } from './consent.ts'
export type {
  ActKind, ActMethod, ActRequest, ActResult, ActTarget, ActTiming, BackendHealth, BackendId, BlockedBy, BlockerInfo, BlockerKind, CapabilityBackend,
  CaptureRect, Choice, MouseButton, MouseState, OpenDialog, SurfaceTarget, VlaSurface,
} from './types.ts'
export {
  ACT_KINDS, ACT_METHODS, BACKEND_IDS, BLOCKER_BUNDLE_IDS, BLOCKER_KINDS, CONSENT_BUNDLE_IDS, GATED_PROMPT_BUNDLE_IDS, SENSITIVE_BLOCKER_KINDS, SENSITIVE_BUNDLE_IDS, SURFACE_TARGETS, isConsentWindow, blockerFromError, blockerFromPageText, blockerFromWindow, blockerFromWindows, blockerMessage,
} from './types.ts'
export type {
  AxTreeOptions, AxTreeReply, BrowserInfo, CaptureOptions, CaptureReply, FrontTaken, FrontWatch, HelperEvent, HelperHello, HelperPort, HelperReply, HelperState, HelperVlaSurfaceOptions,
  HelperClientOptions, HelperReadTextOptions, HelperReadTextReply, LeaseSetOptions, OpenTabInfo, OpenUrlOptions, OpenUrlReply, SocketHelperOptions, StreamFrame, StreamFrameOptions, StreamInfo, StreamStartOptions, TextRow,
} from './helper-port.ts'
export type { NoPage } from './helper-port.ts'
export { FOREGROUND_LEASE_MS, HELPER_PROTOCOL_VERSION, HELPER_SOCKET, HelperClient, HelperVlaSurface, OffHelperPort, SocketHelperPort, openerMark, refusalFromHelper, windowFromHelper } from './helper-port.ts'
export { countingSent, noteSent } from './sent.ts'
export type { AxChoiceUnresolved, AxFindOptions, AxMatchOptions, AxNode, AxQuery, AxScope, AxSurface } from './ax-backend.ts'
export { AX_CHOICE_ROLES, AX_CONTAINER_ROLES, AX_INTERACTIVE_ROLES, AxBackend, axBounds, countCutTexts, choiceTarget, matchAxNodes, normaliseAxScope, normaliseRole, parseAxText, scopeAxContainers, scopeAxNodes } from './ax-backend.ts'
export type { EventMode, EventOptions } from './event-backend.ts'
export { EventBackend } from './event-backend.ts'
export type { CdpLocated, CdpOptions, CdpQuery, CdpTarget, PageCover, PageFrame, PageLayout, WebSocketFactory, WebSocketLike } from './cdp-backend.ts'
export { CdpBackend, CdpVlaSurface, listCdpTargets, pagePoint } from './cdp-backend.ts'
export type {
  VlaActions, VlaBackendOptions, VlaConfig, VlaConnector, VlaEndRule, VlaEndpointStatus, VlaInstruction, VlaMessage, VlaObs, VlaObsAck, VlaPlatform, VlaRect, VlaRow,
  VlaRunOptions, VlaRunResult, VlaServerConfig, VlaSession, VlaSignal, VlaStep, VlaStepStatus, VlaTransport, VlaView, VlaViewRefused, VlaViewSet, VlaWarmup,
} from './vla-backend.ts'
export { VLA_CLOSE_REFUSED, VLA_PACKAGE_VERSION, VLA_PROTOCOL_VERSION, VlaBackend, VlaClosed, VlaStepPlayer, connectVlaWebSocket, decodeVla, encodeVla, pressesTwice, validateVla } from './vla-backend.ts'
export type {
  DecisionAnswer, DecisionBackendOptions, DecisionCallOptions, DecisionDialect, DecisionEndpointConfig, DecisionImage, DecisionLocality, DecisionQuestion, DecisionRequest, DecisionResult, DecisionUsage,
} from './decision-backend.ts'
export {
  DECISION_DEFAULT_COOLDOWN_MS, DECISION_DEFAULT_TIMEOUT_MS, DECISION_MAX_BODY_BYTES, DECISION_MAX_IMAGE_BYTES, DECISION_MAX_IMAGES, DECISION_MAX_QUESTIONS,
  DecisionBackend, buildGoogleDecisionsPayload, buildSystemOnePayload, inferDecisionDialect, validateDecisionQuestions,
} from './decision-backend.ts'
export type { HealthReport, PageGovernor, RegistryOptions } from './registry.ts'
export { CapabilityRegistry } from './registry.ts'
export type { BrowserIdentity, BrowserProbe } from './cdp-browser.ts'
export { identifyBrowser, localProbe, machineProbe } from './cdp-browser.ts'
