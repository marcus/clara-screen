# Security policy

## Report privately

Use [GitHub private vulnerability reporting](https://github.com/marcus/clara-screen/security/advisories/new). If the form is unavailable, request a private contact in an issue without including any technical details. Please give maintainers time to investigate and coordinate a fix before publishing a reproduction.

Include the release or commit, macOS version, affected interface, effective profile and a minimal reproduction with synthetic data. Describe the access you expected and what crossed that boundary. Omit tokens, screenshots, private URLs, certificates and raw logs. We focus fixes on the latest release and the development branch.

## What you are trusting

- **The helper.** macOS Transparency, Consent, and Control (TCC) grants Accessibility and Screen Recording to Clara Screen. They enable inspection, input and capture across apps. macOS may separately ask about Automation when one process controls another app. Review the requesting process and target each time.
- **Local processes.** The helper accepts requests on a user-owned Unix socket. Processes running as the same user can speak the native protocol directly. TypeScript policies, caller labels and audit hooks apply to clients going through the session. Of the app rules, a direct client is held to the helper’s built-in list of hidden apps, which no client can open, and to whatever rules that client chooses to state. Use a separate macOS account or a disposable VM for untrusted code.
- **The client and model.** Even the `readonly` profile allows private screen contents to leave your Mac through an MCP client. A configured pointer model receives frames and instructions. A DevTools connection can control a browser session. Use isolated profiles and trusted endpoints. Treat text on screen as untrusted input.
- **The task.** The default `concurrent` profile permits background input. A background click can submit a form, send a message or change data. Start with `readonly`, hide sensitive apps and grant only the access you need. Check the [profile table and limits](docs/security-and-policy.md).

If input goes wrong, press **Control + Option + Command + Period** while the helper’s event tap is active. Disconnect the client. Revoke the helper’s grants in System Settings → Privacy & Security if access must stop. The stop shortcut interrupts input. It does not revoke screen access or recall data already sent to a client.
