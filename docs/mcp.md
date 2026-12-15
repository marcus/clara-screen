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

## Tell agents apart

Each caller’s cursor, action pill and window outline share one colour. A caller that names none gets one of twelve, fixed by its `--caller` name, so `claude-code` and `codex` keep their own from one session to the next. The four names used in this guide and in the app’s setup tab (`claude-code`, `codex`, `cursor` and `mcp-client`) get four colours that are easy to tell apart.

Names that differ only by a number at the end get different colours, twelve in a row before one comes round again: `agent-4`, `agent-5` and `agent-6`, or `claude-code` and `claude-code-2`. Two names that differ in anything else land on the same colour one time in twelve, so among four such callers some two share one about four times in ten. Where that matters, choose the colours yourself.

Sessions that share a name share a colour and a cursor. To tell two sessions of one client apart, give each its own `--caller`. A policy file that binds a caller by name covers only that name, so bind the new one too. A server started without `--caller` or `CLARA_SCREEN_CALLER` is named after its client and its process number, so it does not keep a colour from one start to the next.

To bind a server to a profile in a policy file, start it with a name, by `--caller` or `CLARA_SCREEN_CALLER`, and bind that name. A server that was started with a name keeps it, whatever the name is and whatever its client calls itself. The name a client gives itself when it connects is that client’s own word: a profile bound to such a name would restrict nothing that the client could not undo by giving another name, and the process number beside it is new at every start. The binding that holds is the name the server is started with. A server that was started with no name takes its client’s name once, and only before its first tool call. Until then, and for as long as it runs when its client calls a tool before it has introduced itself, it is the caller of the command line, `cli-` and the name of the user’s account. A lease and a person’s stop are kept by the caller’s name, so they stay with one caller.

To choose a colour, add `--colour` with a hex value such as `#2f6fd0` to the arguments, or set `CLARA_SCREEN_COLOUR`. The spellings `--color` and `CLARA_SCREEN_COLOR` work too. A value that is not a hex colour is refused on the command line. From the environment it is ignored, and `desktop_health` and `desktop_policy` list a warning.

## Results

Each tool result is sent twice, as the MCP specification recommends for structured results: as JSON in a text block and as `structuredContent`. Most clients hand their model one of the two, and with those there is nothing to save: Claude Code gave its model the same result, at the same count of tokens, with the option below and without it. Only the line on the pipe was shorter. For a client that hands its model both, or that leaves out the image of a `desktop_look` when `structuredContent` is present, add `--structured-content off` to the server's command line (`clara-screen mcp` and `clara-screen-mcp` both take it) or set `CLARA_SCREEN_STRUCTURED_CONTENT=off`. Results then carry the text block alone, with the same JSON, the same failure mark and the image. The value is `on` or `off`. A command line with any other word, or with no value after the option, is refused with exit status 2 before anything is served. A variable that is neither is not used, and `desktop_health` says so in `warnings`.

## A picture after an act

`desktop_act`, `desktop_intent` and `desktop_batch` take `afterShot: true`. Once the call is done a look is taken at its window, and the result has `afterShot` with the look’s `shot`, `path`, `size` and `scale`. No image is attached: a model that wants to see the window calls `desktop_look`, and a host reads the file. Where no picture could be taken, the call’s own answer stands and `afterShot` has `error` with a code and a message. An act that was refused by the helper or by a page has its picture in `error.detail.afterShot`, and a call that was refused before it was let through to its window has none. A batch takes one picture when it ends or stops, of the window its last act or intent step went to. A step asks for its own in its `args`, and where the last step that ran took one, that picture is the batch’s too.

To have one taken after every act and every intent without touching a call, add `--after-shot on` to the server’s command line (`clara-screen mcp` and `clara-screen-mcp` both take it, and so does every `clara-screen` command) or set `CLARA_SCREEN_AFTER_SHOT=on`. No call turns that off. With `--audit`, each act’s line then holds the shot and its file. The value is `on` or `off`. A command line with any other word, or with no value after the option, is refused with exit status 2. From the environment such a value is not used, and `desktop_health` lists a warning.

The file is removed after about an hour, so a host that keeps pictures copies each one as it comes. [Audit and approval hooks](security-and-policy.md#audit-and-approval-hooks) says how long exactly, what policy has to say about the look, and which calls take no picture.

## Verify the connection

Restart the client or reload its MCP configuration. In a new session ask it to perform these steps in order.

1. Call `desktop_policy` with `{"action":"show"}`. Confirm `profile.name` is `readonly`, check `source` and resolve any warnings.
2. Call `desktop_health` with `{}`. Check the backends you intend to use. A missing VLA server is normal.
3. With a blank document open, call `desktop_windows` with `{"app":"TextEdit"}`. Pass the returned window number to `desktop_ax`. Screenshots from `desktop_look` include an image by default. Avoid capturing private content. A `desktop_look` step inside `desktop_batch` attaches its image too, under a line naming its step. The newest picture is always attached, at any size, as a look on its own would attach it. Earlier ones are added newest first while the batch has at most 8 images and its reply stays within 1 MB, which some clients require: the megabyte limits the earlier pictures, not the newest. `imagesOmitted` lists the steps whose picture was left out: for that limit, because a later step wrote its picture to the same file, or because the file could not be read. A picture is a third larger in the reply than on disk, so two fit while each is under about 370 KB of JPEG and eight while each is under about 90 KB. A smaller `edge`, a lower `quality` or a `crop` fits more. Set `image: false` on a step to get its path alone.

To preview a refusal without sending input, call `desktop_policy` with

```json
{"action":"check","actionClass":"act.background","bundle":"com.apple.TextEdit"}
```

Expect `effect: deny` under `readonly`. To allow background input, review the [risk profiles](security-and-policy.md) and restart the server with the profile you choose. `supervised` allows background actions. Policy prompts need an approval handler, which the standard server does not install.

If discovery fails, run the launcher with `tools` from Terminal and check the path and permissions. If discovery works but desktop calls fail, check the app, grants and socket. For tool names and routing see [Architecture](architecture.md).
