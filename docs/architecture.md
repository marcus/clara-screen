# clara-screen Architecture

## 1. Separation of Concerns

`clara-screen` is organized into three strictly layered components:

### Layer 1: Capability Engine
Knows how to observe and act on desktop surfaces; contains no policy decisions (only physical safety invariants in the native macOS helper: stop key `ctrl+opt+cmd+.`, visible agent overlay cursors, user-input event tap, and TCC hidden-bundle exclusion in ScreenCaptureKit).

- **Observation backends**:
  - `ax`: macOS Accessibility tree (`Clara Screen.app`), cached per window generation, with skeleton and query filtering.
  - `pixels`: ScreenCaptureKit one-shot capture (`SCScreenshotManager`) and on-demand per-window `SCStream` frame streaming for real-time VLA control.
  - `dom`: Chrome DevTools Protocol (`CDP`) observation for Chromium/Electron targets.
- **Actuation backends**:
  - `ax`: Background AX actions (`AXPress`, `AXSetValue`, `AXShowMenu`, menu bar, named actions).
  - `window_event`: Window-targeted `CGEventPostToPid` / SkyLight events (background clicks, right-clicks, scroll, keys; macOS does not support background drags).
  - `dom_event`: CDP mouse, wheel, keyboard, and drag events (works completely in the background, including drags and sliders).
  - `vla_pointer`: Optional model-agnostic `vla_protocol` WebSocket client (e.g. `Dexter-1 0.8B` on `eagle:8765`), health-checked with circuit-breaker fallback.
  - `foreground_event`: Exclusive foreground lease HID events as a last resort.

### Layer 2: Policy & Guardrails Middleware
Evaluates every request before Layer 1 executes it.

- **Action risk classes**:
  - `observe.metadata` (window list, display bounds)
  - `observe.ax` (accessibility tree text)
  - `observe.pixels` (screenshots, video frames)
  - `act.background` (AX actions, window-targeted events, CDP)
  - `act.foreground` (window focus/raise, real pointer control, global shortcuts)
  - `act.sensitive` (password/secure fields, payment and authentication sheets, and any act marked sensitive)
- **Built-in risk profiles**:
  - `readonly`: observe only (`hidden` apps still excluded).
  - `supervised`: background actions allowed; foreground and sensitive actions require approval via `ApprovalHandler`.
  - `concurrent`: background actions allowed; foreground allowed only when user is idle; sensitive actions require approval.
  - `unattended`: all non-blocked actions allowed (for dedicated hosts or Tart eval VMs).
- **Flexible overrides**: Per-bundle rules (`drive | look | hidden | prompt`), per-caller/model profile binding, and seamless migration from legacy `screen-control.json` (`{ apps: Record<string, AppAccess> }`).

### Layer 3: Agent Interface (Porcelain + Plumbing)
- **Porcelain (`IntentRouter`)**: High-level verbs (`click`, `drag`, `set_field`, `menu`, `scroll_until`) that pick the best available and permitted backend automatically:
  - `click`: `ax -> cdp -> vla (if healthy) -> window_event -> foreground`
  - `drag`: `cdp -> vla+cdp -> vla+foreground -> foreground` (skips broken macOS background `CGEvent` drags)
  - `set_field`: `ax/cdp focus + text`
  - `menu`: `ax menu -> vla nested menu -> foreground`
  - `scroll_until`: deterministic `ax/cdp/event` incremental scroll with text/AX check (does not rely solely on VLA stopping)
- **Plumbing**: Direct low-level tools (`windows`, `look`, `ax`, `act`, `vla`, `cdp`, `lease`) and explicit `strategy` overrides for recovery and eval ablations.

## 2. Optionality of Dexter-1 VLA

The VLA backend is optional by contract:
- If no `vlaEndpoint` is configured, or if the endpoint fails a fast health probe / WebSocket connect, `CapabilityRegistry` marks `vla_pointer` unavailable for a backoff window (circuit breaker) and the router seamlessly executes via `ax`, `cdp`, `window_event`, or `foreground`.
- Explicit `strategy: 'vla'` calls fail cleanly with a structured `vla_unavailable` error so callers and eval harnesses can distinguish missing infrastructure from model failure.

## 3. Design Philosophy: Trust-First, Visible Guardrails, Multi-Agent Concurrency

- **Trust-first personal defaults (`concurrent`):** Rather than locking everything down by default like enterprise software, the default profile allows background observation and actuation freely, allows foreground when the user is idle, and relies on fast, visible guardrails (per-agent colored cursors, window outlines, audit trail, instant user-yield, and hardware stop key). Users running weaker models or shared machines can switch to `supervised` or `readonly` in one config line. Password managers and payment sheets stay excluded from screenshots by default purely to prevent accidental secret leakage into third-party API logs, and remain user-overridable.
- **No opinionated refusals in Layer 1:** Layer 1 exposes everything macOS and app protocols legitimately permit (including installers, System Settings, and ordinary dialogs); Layer 2 policy decides `allow`, `prompt`, or `deny`.
- **First-class blocker detection & unlocked surfaces:** When macOS blocks input (locked screen, TCC consent sheet, SecurityAgent auth modal, or a verification gate), Layer 1 surfaces structured blocker state immediately instead of hanging silently, and supports pluggable unlocked surfaces (`local-macos`, `headless-cdp`, `tart-vm`, `eagle-wayland`).
- **Parallel multi-agent work:** Independent agents hold independent per-window leases (`Leases`), separate colored overlay cursors, concurrent `SCStream`s, and parallel CDP targets. Because `dexter-server` currently enforces a single WebSocket occupant, `VlaBackend` serializes/multiplexes concurrent agent instructions cleanly across one or more pooled VLA endpoints.
