# Optional Dexter-1 pointer model

For a canvas or another control without a useful accessibility label, a vision-language-action (VLA) model can choose pointer movements from an instruction and image frames. Leave the endpoint unset for ordinary AX, browser and window-event automation.

**Data boundary.** The configured server receives frames, pointer state and instructions. Use a disposable window, a trusted server and a protected connection. Keep plain WebSocket traffic on loopback or inside a secure tunnel. Avoid credentials in endpoint URLs, which can appear in health output.

## Start a compatible server

Clara Screen implements MessagePack over WebSocket for `vla_protocol` version **106**. The model and server are separate downloads. Follow the [Dexter server instructions](https://github.com/Steelman-Labs/dexter) and [model card](https://huggingface.co/SteelmanLabs/Dexter-1-0.8B) for hardware and environment requirements. For example, in the upstream server directory on a CUDA host with uv installed, bind to loopback.

```sh
uv sync
uv run dexter-server serve --host 127.0.0.1 --port 8765 --device cuda:0
```

For a remote server, first forward its loopback port to the Mac using a trusted tunnel. From a Clara Screen checkout on the Mac, probe the endpoint without a desktop session.

```sh
export CLARA_SCREEN_VLA_URLS=ws://127.0.0.1:8765/ws
node packages/cli/src/cli.ts vla-check
```

A successful handshake exits 0. The probe does not test model quality. You can also pass `--vla-url` once per endpoint or supply comma-separated URLs. Set the environment in the MCP client’s server configuration if it starts outside your shell.

## Try one instruction

With the helper running, check the profile and window number. Choose an expendable window and replace `123` with its number. This sends pixels to the server and can deliver input.

```sh
node packages/cli/src/cli.ts vla --window 123 --instruction "Click the blue circle"
```

The MCP tool is `desktop_vla`. The [backend](../packages/core/src/capabilities/vla-backend.ts) negotiates a capture rectangle, warms a new frame size and maps the model’s actions back to the target. Requests can queue when a server is occupied. Check the resulting window state before another action.

## Magnify a target and inspect a run

For a small target, give Dexter a rectangle in window points measured from the top-left corner. Include both ends of a drag. The helper magnifies the region and maps actions back to the window. CDP pages reject a region with `bad_request`.

| CLI on `vla` or `intent` | MCP on `desktop_vla` or `desktop_intent` | Effect |
| --- | --- | --- |
| `--roi 100,40,300,200` | `"roi":{"x":100,"y":40,"width":300,"height":200}` | Magnify the specified region. Both accept a comma-separated string or a JSON object. |
| `--trace` | `"trace":true` | Include per-observation timing and pointer state without images. |
| `--no-progress-ms 2200 --no-progress-calls 10` | `"noProgress":{"windowMs":2200,"minCalls":10}` | Tune the two stall thresholds for release tasks. Both must be met. |

Use `--strategy vla` or `"strategy":"vla"` on an intent to require the model. For batch steps put the same fields in `args`. Each instruction reports `telemetry` and any requested `trace`. Read `results` for direct calls and `detail.vla` or `error.detail.vla` for intents. When a later route takes over, the earlier model runs remain in `attempts[].vla`.

A stalled run reports `reason: "no_progress"`. On `partialDelivery: true` the router stops. Inspect the window before sending more input. The reported drag endpoints and displacement describe confirmed movement only.

## When the model is offline

The default probe budget is 1.5 seconds and the default cooldown after failure is 30 seconds. Health and queue state live in the running process. Check `health --force` to refresh availability. If the handshake fails, check the WebSocket path and protocol version.

An automatic intent skips unavailable VLA routes and continues with the [remaining candidates](architecture.md#automatic-routes) where policy permits. An explicit `--strategy vla` or direct VLA request can return `vla_unavailable` when the endpoint is missing. A queue timeout can report `busy`. To disable VLA, unset `CLARA_SCREEN_VLA_URLS`, remove endpoint flags and restart persistent clients.
