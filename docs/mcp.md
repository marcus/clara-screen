# Connect an MCP client

Clara Screen runs as a **local stdio server**. Your client starts the process and exchanges newline-delimited JSON-RPC over standard input and output. There is no web listener to expose.

[Install the app](getting-started.md) and open it. The examples use the bundled launcher in `/Applications`. The **Agent / MCP Setup** tab generates settings for its actual location with `--profile readonly` and an explicit caller. The generic snippet uses `--caller mcp-client`. Review [caller bindings](security-and-policy.md) before allowing access to private windows.

## Claude Code

From the project where you want to use the server, register it with [Claude Code](https://code.claude.com/docs/en/mcp).

```sh
claude mcp add --transport stdio clara-screen -- "/Applications/Clara Screen.app/Contents/Resources/bin/clara-screen" mcp --profile readonly --caller claude-code
claude mcp get clara-screen
```

## Codex

Use the [Codex MCP CLI](https://developers.openai.com/codex/mcp/) to register the same server.

```sh
codex mcp add clara-screen -- "/Applications/Clara Screen.app/Contents/Resources/bin/clara-screen" mcp --profile readonly --caller codex
codex mcp get clara-screen
```

## Cursor and other clients

Merge the entry into `mcpServers` in [Cursor’s MCP configuration](https://cursor.com/docs/context/mcp) at `~/.cursor/mcp.json`. Keep existing servers. For another stdio client, supply the same executable and argument list as separate fields. Use an absolute path without shell quotes inside the value.

```json
{
  "mcpServers": {
    "clara-screen": {
      "command": "/Applications/Clara Screen.app/Contents/Resources/bin/clara-screen",
      "args": ["mcp", "--profile", "readonly", "--caller", "cursor"]
    }
  }
}
```

For a **source checkout**, run `npm ci` first. Use the absolute path from `node -p 'process.execPath'` as the executable and replace the leading `mcp` argument with the absolute path to `packages/cli/src/mcp.ts`. GUI clients may have a different PATH from Terminal. Keep the checkout in place.

## Results

Each tool result is sent twice, as the MCP specification recommends for structured results: as JSON in a text block and as `structuredContent`. Most clients hand their model one of the two, and with those there is nothing to save: Claude Code gave its model the same result, at the same count of tokens, with the option below and without it. Only the line on the pipe was shorter. For a client that hands its model both, or that leaves out the image of a `desktop_look` when `structuredContent` is present, add `--structured-content off` to the server's command line (`clara-screen mcp` and `clara-screen-mcp` both take it) or set `CLARA_SCREEN_STRUCTURED_CONTENT=off`. Results then carry the text block alone, with the same JSON, the same failure mark and the image. The value is `on` or `off`. A command line with any other word, or with no value after the option, is refused with exit status 2 before anything is served. A variable that is neither is not used, and `desktop_health` says so in `warnings`.

## Verify the connection

Restart the client or reload its MCP configuration. In a new session ask it to perform these steps in order.

1. Call `desktop_policy` with `{"action":"show"}`. Confirm `profile.name` is `readonly`, check `source` and resolve any warnings.
2. Call `desktop_health` with `{}`. Check the backends you intend to use. A missing VLA server is normal.
3. With a blank document open, call `desktop_windows` with `{"app":"TextEdit"}`. Pass the returned window number to `desktop_ax`. Screenshots from `desktop_look` include an image by default. Avoid capturing private content.

To preview a refusal without sending input, call `desktop_policy` with

```json
{"action":"check","actionClass":"act.background","bundle":"com.apple.TextEdit"}
```

Expect `effect: deny` under `readonly`. To allow background input, review the [risk profiles](security-and-policy.md) and restart the server with the profile you choose. `supervised` allows background actions. Policy prompts need an approval handler, which the standard server does not install.

If discovery fails, run the launcher with `tools` from Terminal and check the path and permissions. If discovery works but desktop calls fail, check the app, grants and socket. For tool names and routing see [Architecture](architecture.md).
