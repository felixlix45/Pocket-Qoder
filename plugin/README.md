# Pocket Qoder Plugin (Mode A — HTTP Hooks)

The Pocket Qoder plugin connects an existing Qoder CLI session on your computer to the Pocket Qoder Android companion app over local HTTP hooks. It is one of two bridge modes:

- **Mode A (`HTTP_HOOKS`) — this plugin.** Qoder CLI runs normally in your terminal and posts lifecycle events to the bridge over loopback HTTP. Approvals appear on your phone; if the bridge or phone is unavailable, the bridge defers (`200 {}`) so Qoder CLI falls back to its own local prompt. `canInterrupt` is `false` in this mode.
- **Mode B (`AGENT_SDK`) — bridge `run` command.** The bridge itself drives the Qoder Agent SDK (`pocket-qoder run "<prompt>"`) with fail-closed `canUseTool` decisions and `canInterrupt: true` after the runtime session initializes. Mode B loads **no** plugin hooks (`settingSources: []`, `plugins: []`), so do not use this plugin to supervise Mode B.

Repository tests validate the plugin manifest, hook table, and bridge HTTP handling locally. They do **not** prove compatibility with every Qoder CLI release: hook grammar, settings names, and allowlist matching are controlled by your installed Qoder CLI version and should be confirmed against its official documentation and `--help` output.

## Package layout

- `.qoder-plugin/plugin.json` — plugin manifest (`name: "pocket-qoder"`, `version: "0.1.0"`, `hooks: "./hooks/hooks.json"`). The manifest intentionally lives in `.qoder-plugin/`, not at the plugin root.
- `hooks/hooks.json` — outer `{ "hooks": { ... } }` object declaring **18** HTTP hooks, each in a matcher-free group `{ "hooks": [ ... ] }` with keys limited to `type`, `url`, `headers`, `allowedEnvVars`, `timeout`.
- `README.md` — this operator guide.
- `test/*.test.mjs` — pure Node tests (`node --test plugin/test/*.mjs`). No `qoder` CLI process is launched by tests.

All hook URLs are `http://127.0.0.1:8788/hooks/<Event>`. Port `8788` is the bridge's default HTTP hook port and is **hardcoded** in `hooks.json`; passing `--hook-port` (or `--ports` with a different second port) to the bridge makes the default plugin URLs unreachable unless you edit `hooks.json` accordingly.

## Prerequisites and tokens

1. Node.js 20 or newer, the bridge built (`npm run build:bridge` from repo root, or `npm --prefix bridge run build`), and Qoder CLI installed and signed in.
2. Two **separate** bearer secrets exist in the bridge — do not confuse them:
   - `POCKET_QODER_TOKEN` — the **HTTP hook token**. Authenticate CLI HTTP hooks with this token. It is never sent to the phone.
   - `POCKET_QODER_PAIR_TOKEN` — the **phone pairing token**. Embedded in the `pocketqoder://pair?...` QR link for WebSocket auth. Never put it in hook headers or CLI settings.
3. Unless a non-empty environment override of at least 16 characters is supplied (`process.env.X || undefined`, so an empty string `""` also counts as unset), **each token is generated randomly per bridge process**. Restarting the bridge therefore generates a new hook token and a new pair token unless you export stable values before starting it.

For a stable hook token across bridge restarts, choose a long random value (32+ bytes hex is ideal, avoid whitespace) and export the same value to both the bridge and Qoder CLI:

```bash
# Bash / macOS / Linux — generate once, keep private, export to both processes
export POCKET_QODER_TOKEN="$(openssl rand -hex 32)"   # or another >=16-char secret manager value
export POCKET_QODER_PAIR_TOKEN="$(openssl rand -hex 32)"
npm run build:bridge
npm start
```

```powershell
# Windows PowerShell — example for the current shell session
$env:POCKET_QODER_TOKEN = "<same hook token exported to the bridge, >=16 chars>"
```

The bridge prints `export POCKET_QODER_TOKEN="..."` (and a PowerShell `$env:POCKET_QODER_TOKEN=...` line) at startup so you can paste the current hook token into the shell where you launch Qoder CLI. `hooks.json` uses `headers.Authorization: "Bearer ${POCKET_QODER_TOKEN}"` and `allowedEnvVars: ["POCKET_QODER_TOKEN"]` so Qoder CLI substitutes that variable into the HTTP header. If the variable is unset in the CLI environment, requests fail bridge auth (`401`).

## Install and validate with Qoder CLI

On Windows (and some multi-install setups) the `qoder` command on `PATH` can be the Qoder IDE launcher while `qodercli` is the Qoder CLI executable, or vice versa depending on installation method. Do not assume which name is the CLI without checking:

```bash
# Bash / Git Bash
which -a qoder qodercli
qodercli --version
qoder --version
```

```powershell
# PowerShell
Get-Command qoder, qodercli -All
qodercli --version
```

Use whichever executable reports Qoder CLI (`qodercli` in the examples below — substitute `qoder` if that is your CLI executable). Point `--plugin-dir` at this directory (the folder containing `.qoder-plugin/`, not the repo root and not `.qoder-plugin/` itself):

```bash
qodercli --plugin-dir /absolute/path/to/repository/plugin
```

Typical operator flow:

1. Start the bridge (`npm start` from repo root, or `node bridge/dist/cli.js`) and leave port `8788` bound on loopback.
2. Export `POCKET_QODER_TOKEN` in the terminal where `qodercli` will run.
3. Configure `allowedHttpHookUrls` (see below) and start `qodercli` with `--plugin-dir /absolute/path/to/repository/plugin` (or install the plugin through the CLI's `plugins` command if your build supports installing from a local path; run `qodercli plugins --help` for exact subcommands).
4. Run `qodercli plugins validate` (when offered by your CLI build; confirm via `qodercli plugins --help`) against this plugin directory to catch manifest or hook-schema errors before launching a session.
5. Inside a running CLI session, use the CLI's `/reload` (or plugin `reload`) command to reload `hooks.json` after editing hook definitions. Changing `POCKET_QODER_TOKEN` requires **restarting the `qodercli` process**, because `allowedEnvVars` is resolved from the CLI process environment at request time — `/reload` reloads `hooks.json`, not the process environment.

## HTTP hook URL allowlist (`allowedHttpHookUrls`)

Qoder CLI's hook security model may block HTTP hooks unless the target URL matches `allowedHttpHookUrls` in your CLI settings (for example `.qoder/settings.json`, `.qoder/settings.local.json`, or user settings — use the settings path documented for your CLI version). A loopback rule such as `http://127.0.0.1:8788/hooks/*` (or an explicit list of the 18 exact `http://127.0.0.1:8788/hooks/<Event>` URLs) covers this plugin.

Treat wildcard grammar (`*`, path suffix rules) and the exact settings file precedence as **CLI-version-dependent**: consult your installed CLI's official hook documentation. If wildcard entries do not match on your version, list all 18 exact URLs from `hooks.json` in `allowedHttpHookUrls`. Only allowlist `http://127.0.0.1:8788/...`; do not allowlist remote HTTP hook origins for this plugin.

## Hook inventory and bridge behavior (all 18 events)

| Event | Timeout in `hooks.json` (s) | Bridge effect (returns `200 {}` unless noted) |
| --- | --- | --- |
| `SessionStart` | 5 | Resets counters, sets `IDLE` (`Session started` / resumed / compacted), clears `activeTool`, mode `HTTP_HOOKS`, `canInterrupt: false`. Does not dismiss pending cards. |
| `SessionEnd` | 5 | Dismisses pending approvals, clears subagent/task/interrupt registrations, sets `IDLE` (`Session ended`) and marks record `ended` (pruned later, not deleted immediately). |
| `UserPromptSubmit` | 5 | `THINKING`, summary from prompt (truncated to 140 chars), resets query start time. |
| `PreToolUse` | 5 | `TOOL_EXEC`, sets `activeTool` `{ name, detail }` and summary `<tool>: <preview>`. |
| `PermissionRequest` | 600 | Interactive approval card (`approval_required`, state `APPROVAL_NEEDED`) when phone connected. See below for responses. |
| `PermissionDenied` | 5 | Observability only. Flashes `ERROR` summary (`Denied <tool>: <reason>` from `reason` or `denial_reason`) for 2.5 s and reverts to base state (or keeps `APPROVAL_NEEDED` if a request is pending). Never returns `retry` or permission decisions. |
| `PostToolUse` | 5 | `THINKING` (`<tool> completed`), clears matching `activeTool`; counts distinct `filesChanged` from successful Write/Edit/MultiEdit/NotebookEdit paths. |
| `PostToolUseFailure` | 5 | `IDLE` (`Cancelled <tool>`) when `is_interrupt: true`, otherwise `ERROR` (`<tool> failed: ...`); clears `activeTool`. Head pending `APPROVAL_NEEDED`/`QUESTION_NEEDED` state still wins while approvals are pending. |
| `SubagentStart` | 5 | Adds `agent_id` (fallback `agent_type`, then `subagent`) to a Set; `activeSubagents` is Set size (preserves pending approval state). |
| `SubagentStop` | 5 | Removes that key from the Set; `activeSubagents` is remaining Set size. |
| `TaskCreated` | 5 | Adds `task_id` (fallback `task_subject`) to task Set; sets `activeTasks` and optional `Task: <subject>` summary. |
| `TaskCompleted` | 5 | Removes `task_id` from task Set; sets `activeTasks` and optional `Done: <subject>` summary. |
| `Notification` | 5 | Ignores `notification_type: "permission_prompt"` (avoids duplicate approval alerts); dedupes identical notifications for 5 s; updates `taskSummary` only (does not change state). |
| `Stop` | 5 | Tentative `agent_state` with `state: "SUCCESS"` (`last_assistant_message` ≤140 chars or fallback) for the 5 s celebration window, then reverts to `IDLE` (`Idle`) unless superseded. **Never** emits `session_result` or finishes the session from `Stop`. |
| `StopFailure` | 5 | Dismisses pending approvals and calls `finishSession(..., 'ERROR', ...)` → final `agent_state` `ERROR` + `session_result` with `status: "ERROR"`. |
| `QueryEnd` | 5 | `reason` (or `subtype`) `end_turn`: dismisses pending and `finishSession` `SUCCESS` → final `agent_state` `SUCCESS` + `session_result` (`status: "SUCCESS"`). `abort`/`cancelled`/`interrupted`: dismisses pending and sets `IDLE` `Cancelled by user` (no `session_result`). `max_turns`/`error`/`repeated_tool_call_denied`: dismisses pending and `finishSession` `ERROR` + `session_result`. Unknown reason: dismisses pending and `IDLE` `Query ended (<reason>)` (never claims success). |
| `FileChanged` | 5 | Adds `file_path` to `changedPaths` and updates `filesChanged`. Returns `{}` — **no `watchPaths` directive is returned**, so the CLI keeps its default file-watching behavior. |
| `CwdChanged` | 5 | Supported by the bridge (HTTP `200`, body `{}`). Requires `old_cwd` and `new_cwd` strings ≤4096 chars (400 if either missing or `hook_event_name` mismatches). Updates `repoName` from `new_cwd` (fallback `cwd`) while preserving existing `capabilities` (`mode` and `canInterrupt`), interrupt handlers, and in-flight approvals; keeps the head pending `APPROVAL_NEEDED`/`QUESTION_NEEDED` state when approvals are pending, otherwise leaves current state unchanged. |

`hooks.json` structure notes (enforced by `plugin/test/hooks.test.mjs` and `bridge/test/plugin-hooks-config.test.ts`):

- Exactly the 18 events above; no `Notification`-style extra events and no missing `CwdChanged`/`QueryEnd`.
- Each event maps to one group whose only key is `"hooks"`; each entry is `{ type: "http", url, headers: { Authorization: "Bearer ${POCKET_QODER_TOKEN}" }, allowedEnvVars: ["POCKET_QODER_TOKEN"], timeout }`. Matchers are omitted so hooks apply to all tools.
- Non-`PermissionRequest` timeouts are 5 s (CLI hook timeout). `PermissionRequest` timeout is `600` s so the CLI will hold the HTTP request long enough for a human decision, while the bridge's own approval timer is bounded separately (below).

## `PermissionRequest` decisions, timeouts, and session allow

The bridge's HTTP `PermissionRequest` handler returns HTTP `200` in every normal completion path, with one of three bodies:

1. **Phone approves once:**
   ```json
   { "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": { "behavior": "allow" } } }
   ```
2. **Phone approves with narrow session permission** (only when `allowForSession` was requested by phone and `supportsSessionAllow` is true):
   ```json
   {
     "hookSpecificOutput": {
       "hookEventName": "PermissionRequest",
       "decision": {
         "behavior": "allow",
         "updatedPermissions": [
           { "type": "addRules", "behavior": "allow", "destination": "session", "rules": [{ "toolName": "Bash", "ruleContent": "npm test" }] }
         ]
       }
     }
   }
   ```
3. **Phone denies:** `decision` is `{ "behavior": "deny", "message": "<reason or default>" }`.
4. **Defer (`{}`):** `200 {}` is returned when no phone is connected, bridge is closing/closed, approval timer expires, bridge queue is full, the outcome is `DEFER` (or otherwise neither allow nor deny), or an internal error occurs. `{}` tells Qoder CLI to handle the permission prompt itself (its normal local prompt/permission mode), which is why Mode A is **not fail-closed**.
5. **Client disconnect:** if the CLI aborts the HTTP request (`req` `aborted` or `res` `close` before `writableFinished`), the pending entry is settled via `'Cancelled on host'` (`DEFER`), no response body is written to the disconnected client, and a still-connected phone receives `approval_dismissed` plus an updated `agent_state` so the card is removed without a phone click.

Three clocks matter — do not confuse them:

- **Bridge approval timer** (`BridgeOptions.approvalTimeoutMs`, CLI `--approval-timeout <seconds>`): default **120** s, must be `> 0` and strictly `< 600` s. On expiry the phone card is dismissed with `approval_dismissed` and Mode A returns `200 {}`. The bridge sends one `approval_dismissed` for **every** settled pending card — phone approve/deny/cancel decisions, question answers, approval timeout, and host abort — and the Android phone keeps a submitted card at the head of its FIFO (controls disabled) until `approval_dismissed` arrives, then removes it and advances to the next pending card.
- **CLI HTTP hook timeout** (`hooks.json` `timeout`): `600` s for `PermissionRequest`, `5` s for the other 17 hooks. Because the bridge timer (≤600 s, default 120 s) resolves before the 600 s HTTP timeout, the bridge normally answers before the CLI gives up on the socket.
- **Mode B inner `canUseTool` timer:** defaults to 120 s in `sdk-runner.ts` (a separate code path; CLI `run` currently does not pass `approvalTimeoutMs` into `runSdk`).

### Session allow rules (`supportsSessionAllow`, `addRules`)

`supportsSessionAllow` on `approval_required` is `true` only when the CLI supplied `permission_suggestions` containing an `addRules` suggestion with `behavior: "allow"` whose rules survive bridge filtering:

- `rule.toolName` must equal the current `tool_name` (no cross-tool widening).
- `ruleContent` must be a non-empty exact string (≤2000 chars), not bare tool name or `*`, containing no `*`, `?`, `[`, `]`, or control characters.
- Only `type: "addRules"`, `behavior: "allow"`, `destination: "session"` updates are emitted — never persistent settings destinations, `setMode`, `removeRules`, `replaceRules`, or directory additions.

`sessionAllowPreview` is omitted (never `null`) when unsupported; when present it looks like `Bash(npm test) (this session only)`. If your CLI suggestion uses wildcard content such as `npm test:*`, the bridge drops it and `supportsSessionAllow` is `false` — choose "allow once" or tighten CLI rule suggestions to exact commands.

## Headless / fast mode caution (`headlessFastMode`)

Qoder CLI documents settings such as `headlessFastMode` for non-interactive/fast automation. Do not enable `headlessFastMode` or bypass-permission modes for supervised Pocket Qoder sessions unless you have verified how your CLI version treats HTTP `PermissionRequest` hooks in that mode: fast/headless modes that skip interactive permission prompts can bypass or auto-resolve tool calls without showing your phone a card. For supervised runs keep the default permission mode. (Mode B SDK runs also pin `permissionMode: "default"` and `disableBypassPermissionsMode: "disable"` internally.)

## Network reachability, phone pairing, and `Tailscale`

- **Hooks stay on loopback.** The bridge HTTP hook server binds `127.0.0.1` (loopback-only guard in `BridgeService`; non-loopback `hookHost` throws). Do not reverse-proxy `/hooks/` to the LAN or internet.
- **Phone WebSocket is separate.** The phone connects to the bridge WS port (default `8787`) using `pairToken` from the QR pairing URI, not the hook token.
- **Cleartext `ws://` warning:** pairing URIs use `ws://` (no TLS). Use only on a trusted LAN or overlay network. Anyone who can reach the WS port with the pair token can approve/deny tool calls.
- **`Tailscale`:** auto-detected host selection prefers physical `192.168.x.x` Wi-Fi over Tailscale `100.x` addresses. If you want the phone to connect over Tailscale, start the bridge with `--host <your-tailscale-ip>` and confirm the QR payload uses that IP.
- **Pairing URI encoding facts (actual source):** in `bridge/src/network.ts`, `buildPairingUri` builds `` `pocketqoder://pair?url=${wsUrl}&token=${token}` `` by **raw string interpolation** (it does **not** call `encodeURIComponent`). `wsUrl` comes from `buildWebSocketUrl` (`ws://` + host with IPv6 brackets via `formatHostForUrl` + `:` + port) and its host passed `validateAdvertisedHost` (no URL delimiters in the host). The bridge enforces `pairToken` length **≥16** characters and generates a random 64-hex token by default.
  Android `PairingParser` (`android-client/app/src/main/java/com/pocketqoder/model/PairingParser.kt`) parses that query as follows:
  - Outer text trimmed, `1..4096` chars, no ISO control chars, scheme `pocketqoder` (case-insensitive) and authority `pair` (case-insensitive), no `#` anywhere after `://`; query split on `&`, empty segments skipped, each segment split at its first `=`.
  - Keys and values go through `decodePercentOnce`: each `%` must be followed by 2 hex digits, bytes decode as UTF-8, decoded ISO control chars are rejected, and `+` stays a literal `+` (not a space). A literal `=` after the first `=` in a value is preserved.
  - Empty decoded keys, duplicate decoded keys (so duplicate `url`/`token` keys), missing `url`/`token`, a `token` param inside the inner `url`, or userinfo/fragment in `url` are rejected; extra distinct keys are ignored. Inner `url` scheme must be `ws`/`wss` with port absent or `1..65535`; decoded `token` must trim to non-empty `≤512` chars with no whitespace or ISO control chars (manual entry `validate` does not enforce ≥16; the bridge enforces ≥16 on its own `pairToken`).
  - Practical consequence of raw interpolation (not a separate bridge character whitelist): tokens whose characters are unchanged by that grammar — including the default random 64-hex tokens — round-trip cleanly. Characters that are structural in this grammar behave as syntax rather than data: a literal `&` in a raw token starts a new query segment, `#` triggers fragment rejection, and `%` introduces a percent escape, so raw values containing them will not parse back to the same token.

## Troubleshooting

- **`401 unauthorized` on hook posts:** `POCKET_QODER_TOKEN` in the CLI process environment does not match the bridge's current hook token (common right after restarting the bridge with random tokens). Re-export the token printed by the bridge and restart `qodercli`; `/reload` alone may not refresh process env.
- **`4401` / `4403` / `4409` WS close codes on phone:** wrong pair token (`4401`), Origin header sent by a browser-like client (`4403`), or a second controller already connected (`4409`). Close the other phone session first.
- **Bridge starts on a different `--hook-port`:** default plugin URLs still target `8788`; keep default ports for plugin use.
- **Approvals return immediately to terminal:** phone disconnected (`4409`/timeout), bridge approval timer elapsed (default `120` s), or no phone connected. Check phone foreground connection and that `headlessFastMode`/bypass modes are off.
- **Hook payload `400`:** e.g. `CwdChanged` missing `old_cwd`/`new_cwd`, `FileChanged` missing `file_path`, non-object JSON, body over 256 KiB (`413`), or `hook_event_name` mismatching the URL event. Unsupported event names return `404 unknown_hook_event`; non-POST returns `405`; `Origin` header returns `403`.
- **Validate locally without Qoder CLI:** run `node --test plugin/test/*.mjs` and `npm run test:bridge` (includes `plugin-hooks-config.test.ts` posting all 18 events to a real `BridgeService` and asserting HTTP 200).

## Official references

- Qoder CLI hook reference and plugin documentation: https://docs.qoder.com/cli/hooks-reference.md and https://docs.qoder.com/cli/plugins.md (check the pages matching your installed CLI version; field names and settings such as `allowedHttpHookUrls` and `headlessFastMode` are defined by Qoder CLI, not by this repository).
- Qoder Agent SDK (Mode B, separate from this plugin): `@qoder-ai/qoder-agent-sdk` version pinned in `bridge/package.json`.
