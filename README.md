# Pocket Qoder

Pocket Qoder turns an Android phone into a desk companion for Qoder coding sessions on your computer. It shows live agent state (`IDLE`, `THINKING`, `TOOL_EXEC`, `APPROVAL_NEEDED`, `QUESTION_NEEDED`, `SUCCESS`, `ERROR`), streams approval and `AskUserQuestion` cards to your phone, and lets you approve/deny or answer over WebSocket.

- **Bridge (`bridge/`)** — Node.js 20+ TypeScript service (npm package `pocket-qoder`, ESM, bin `pocket-qoder` → `dist/cli.js`). Runs a loopback HTTP hook receiver, a LAN WebSocket server, and an optional supervised Agent SDK runner (`run`).
- **Qoder CLI plugin (`plugin/`)** — HTTP-hook plugin (Mode A) forwarding 18 Qoder CLI hook events to the bridge.
- **Android companion (`android-client/`)** — native Jetpack Compose app (`com.pocketqoder`) pairing via QR code over WebSocket.
- **Monorepo layout:** root `package.json` is `private: true` and only forwards npm scripts; there are **no npm workspaces**. License is **MIT** (`LICENSE` and `bridge/LICENSE`).

## Status and real validation caveats

- **Verified locally:** bridge typecheck/build, bridge and plugin unit/integration tests, `qodercli plugins validate ./plugin`, and `npm pack ./bridge --dry-run --ignore-scripts --json`. Android `assembleDebug`, `assembleRelease`, `assembleDebugAndroidTest`, debug/release unit tests (57 each), `lintDebug`/`lintRelease` (0 errors), main Java 17 bytecode (major 61), and `connectedDebugAndroidTest` (`PocketQoderGoldenTest`, 15 tests on an API 36 emulator) also pass locally. Mock-bridge WebSocket approval/question round-trip and **live Mode A model E2E** (`qodercli` 1.2.6 with `--plugin-dir`, `--permission-mode default`, `--model Kimi-K3.2-Flash` → `PermissionRequest` → emulator approval card → Volume Up `keyevent` approval → `Bash` command executed with expected marker file → `approval_dismissed` cleared card → CLI exit `0`) both passed on an API 36 emulator, as did HTTP offline-phone `200 {}` fallback and `401` hook auth. Live **Mode B** model runs also passed on an API 36 emulator with `--model Kimi-K3.2-Flash` and local `qodercliAuth()` login: Bash `canUseTool` approval → `Approve` → marker written → CLI exit `0`; `AskUserQuestion` chip select → `Submit answers` → `question_answer` → model echoed chosen label in summary → exit `0`; approved 60 s `node -e` timer running → HUD `STOP` (`interrupt_session`) → `Stopped by user from Pocket Qoder` in ~4.5 s → exit `1`; pending card `Deny & Stop` → task aborted in ~2.2 s (`Operation aborted`) → exit `1` (processes exited cleanly ~1.5–2.6 s after bridge completion).
- **Android toolchain (from `android-client` Gradle files, which are authoritative):** `minSdk 30`, `targetSdk 36`, `compileSdk 37` with `compileSdkMinor = 1` (platform `android-37.1`, required by Compose `ui` `1.13.1`), AGP `9.5.3` (built-in Kotlin), Compose compiler plugin `org.jetbrains.kotlin.plugin.compose` `2.5.0`, Gradle wrapper `9.9.4`, and Compose BOM `2026.12.00` (`material3` `1.5.0`). CI and Release use **JDK 21** (`temurin`) while compiled Java/Kotlin bytecode targets **Java 17** (classfile major version `61`). Runtime calls above API 30 still need `Build.VERSION.SDK_INT` guards.
- **GitHub CI & Release `v0.1.0`:** `.github/workflows/ci.yml` runs green on push to `main` (Node 20.x/22.x bridge jobs and Android job). `.github/workflows/release.yml` ran green for tag `v0.1.0` and published [GitHub Release `v0.1.0`](https://github.com/felixlix45/Pocket-Qoder/releases/tag/v0.1.0) with signed universal APK, bridge `.tgz`, plugin `.zip`, and `SHA256SUMS.txt`. Downloaded assets were re-verified locally (`sha256sum -c` OK; APK v2 `apksigner` signature matches production keystore cert SHA-256 `50f485ed380e848ff055c0b2199549dc01457b3d647eebc7c934a90937f13b35`; plugin zip root layout OK). Keep production keystore backup safe — future update-compatible APKs must be signed with the same key.
- **Physical Pixel 4 checks:** installed signed `v0.1.0` release APK on a physical Pixel 4. Verified: optical `Scan QR` camera pairing to bridge QR; physical **Volume Up** approved a live `qodercli` `PermissionRequest` (`Bash` marker command ran, card dismissed, CLI exit `0`); physical **Volume Down** denied another (`echo` file NOT created, `deny` decision reason `"Denied from Pocket Qoder desk companion"`, card dismissed); encrypted pairing persisted across force-stop/cold restart (auto-reconnect ~1 s); live battery/temp pill and multi-minute connection liveness across 45 s heartbeat windows. Pixel 4 was connected via **USB `adb reverse`** (`ws://127.0.0.1:8787`).
- **Not yet verified / incomplete (not claimed as done):** pure Wi-Fi LAN `ws://<host>:8787` connection from Pixel 4 on the test PC (host TCP port unreachable from phone despite Private-profile firewall allow rule; ARP/ping worked — local network filter not fully diagnosed), Tailscale/Doze and long OLED burn-in/thermal soaks on hardware, persistent plugin installation into user-global Qoder settings (only `--plugin-dir` and `plugins validate` used), and **`npm` registry publication** (`pocket-qoder` is **not published on npm**; `npx pocket-qoder` from registry will not work until published — install from the GitHub Release `.tgz` instead).
- **Qoder CLI version dependence:** `allowedHttpHookUrls` wildcard grammar, `plugins validate` subcommands, `/reload` hook reload behavior, and `headlessFastMode` depend on your installed Qoder CLI release and its official documentation. This project relies on public docs and the installed package `.d.ts` types, not private Qoder binary inspection.

## Prerequisites

- **Node.js >= 20** (plugin tests use built-in `node:test`).
- **Qoder CLI** installed and authenticated. On Windows `qoder` can be the IDE launcher while `qodercli` is the CLI (or vice versa): check `Get-Command qoder, qodercli -All` (PowerShell) or `which -a qoder qodercli` (Bash) and run `<candidate> --version`.
- **Android builds:** JDK 21 and Android SDK command-line tools (`sdkmanager`) with `"platform-tools"` and `"platforms;android-37.1"` (matching `compileSdk = 37` + `compileSdkMinor = 1` in `android-client/app/build.gradle.kts`; installed in CI).

## Two separate tokens (do not mix them up)

| Env variable | Protects | Where it goes |
| --- | --- | --- |
| `POCKET_QODER_TOKEN` | **HTTP hooks** on `127.0.0.1:8788` (`Authorization: Bearer ...`) | Exported into the Qoder CLI environment; used by `plugin/hooks/hooks.json` via `allowedEnvVars`. |
| `POCKET_QODER_PAIR_TOKEN` | **Phone WebSocket** pairing on port `8787` | Embedded in the QR pairing URI (`pocketqoder://pair?url=...&token=...`). Never put it in hook headers. |

- Unless overridden, **each token is a fresh random 64-hex string generated per bridge process** — restarting the bridge invalidates old hook headers and phone pairings unless you export stable env values.
- Lookup is `process.env.X || undefined`: **unset or empty `""` env counts as unset** and generates a random token. Non-empty env values shorter than **16** characters throw. Use ≥16 chars (32-byte hex recommended).
- Tokens are compared in constant time (SHA-256 digests + `crypto.timingSafeEqual`) and never written to bridge log files.

## Quick start — Mode A: Qoder CLI HTTP-hooks plugin

Mode A runs Qoder CLI in your terminal and hooks its lifecycle. It is **non-fail-closed**: with no phone connected, on bridge timeout (default 120 s), or on bridge shutdown, the bridge returns `200 {}` (defer) and Qoder CLI falls back to its local prompt. `capabilities.mode` is `HTTP_HOOKS`, `canInterrupt` is `false`.

### 1. Build bridge, set tokens, and start bridge

```bash
npm ci --prefix bridge
npm run build:bridge

# Generate once, keep private, and export the SAME POCKET_QODER_TOKEN to Qoder CLI:
export POCKET_QODER_TOKEN="$(openssl rand -hex 32)"
export POCKET_QODER_PAIR_TOKEN="$(openssl rand -hex 32)"
npm start
```

PowerShell equivalent: `$env:POCKET_QODER_TOKEN = "..."`, `$env:POCKET_QODER_PAIR_TOKEN = "..."`, then `npm start`. Or skip env vars and copy the `POCKET_QODER_TOKEN` export lines and QR code printed at startup. Bridge binds hooks to `http://127.0.0.1:8788` (non-loopback `hookHost` refused) and phone WS to `0.0.0.0:8787`.

### 2. Load plugin in Qoder CLI

`plugin/hooks/hooks.json` hardcodes `http://127.0.0.1:8788/hooks/<Event>`, so keep default hook port `8788` for plugin use (`--hook-port`/`--ports` are parsed but changing them breaks unmodified plugin URLs).

1. Add loopback URLs to CLI settings `allowedHttpHookUrls` (e.g. `http://127.0.0.1:8788/hooks/*` or the 18 exact URLs from `hooks.json`). If wildcards do not match on your CLI version, list all 18 exact URLs. See [official hooks reference](https://docs.qoder.com/cli/hooks-reference.md).
2. Export `POCKET_QODER_TOKEN` in the CLI shell and start `qodercli` (whichever executable passed `--version` as Qoder CLI) with `--plugin-dir /absolute/path/to/repository/plugin` (folder containing `.qoder-plugin/`).
3. Run `qodercli plugins validate` when offered by your CLI (`qodercli plugins --help` lists subcommands). Use `/reload` (or plugin `reload`) after editing `hooks.json`; changing process env vars requires restarting the CLI.
4. Keep `headlessFastMode` and permission-bypass modes off for supervised runs — skipping interactive permission prompts can bypass phone cards.

Full hook table and troubleshooting: [`plugin/README.md`](plugin/README.md).

### 3. Pair phone

- Scan the QR code or enter `ws://<host>:<wsPort>` + pair token manually.
- Pairing URI is `pocketqoder://pair?url=<wsUrl>&token=<pairToken>` where `wsUrl` is `ws://<host>:<wsPort>` (IPv6 hosts bracketed via `formatHostForUrl`, host validated by `validateAdvertisedHost`). In current `bridge/src/network.ts`, `buildPairingUri` uses **raw string interpolation** (`pocketqoder://pair?url=${wsUrl}&token=${token}`), not `encodeURIComponent`. Bridge tokens must be ≥16 chars (default random 64-hex). Android `PairingParser` splits the query on `&` and each segment at its first `=`, percent-decodes keys/values once (`%XX` hex bytes → UTF-8, `+` stays literal, malformed `%` or decoded ISO control chars rejected), and rejects empty/duplicate decoded keys, `#`, invalid `ws`/`wss` `url` values (including userinfo, fragment, out-of-range port, or a `token` param inside `url`), or a trimmed `token` that is empty, >512 chars, or contains whitespace/control chars; extra distinct keys are ignored. Because `token` is interpolated raw, characters that are query syntax (`&`, `#`, `%`) act as syntax rather than literal token data; default hex tokens and `validateAdvertisedHost`-validated hosts contain none of them.
- Auto host selection prefers physical `192.168.x.x` over Tailscale `100.x`; for **Tailscale**, start with `--host <tailscale-ip>`.
- **`ws://` is cleartext:** use only a trusted LAN or Tailscale; never expose port `8787` publicly. Hooks stay loopback-only.

## Mode B — supervised Agent SDK run (`run`)

Mode B drives `query()` from `@qoder-ai/qoder-agent-sdk@1.0.63` (exact pinned dep) and brokers permissions via phone `canUseTool`. Mode B is **fail-closed**.

```bash
npm start -- run "Fix the failing bridge tests and explain why"
node bridge/dist/cli.js --auth-mode local --cwd "D:\Project\Pocket Qoder\repository" run "Add a test for CwdChanged"
```

### CLI flags and argument rules

| Flag | Meaning / validation |
| --- | --- |
| `--host <addr>` | Host advertised in QR `ws://` URL (auto-detected LAN IP by default). |
| `--ports <ws,http>` | Both ports (`0..65535`, `0` = ephemeral), default `8787,8788`. `--ws-port` and `--hook-port` also parsed (not in `--help`). |
| `--approval-timeout <sec>` | Approval timer in seconds: `> 0` and `< 600` (default `120`, converted to ms). `BridgeOptions.approvalTimeoutMs` must be `> 0` and `< 600000` ms. |
| `--cwd <dir>` | SDK working directory (default `process.cwd()`). |
| `--auth-mode <auto\|token\|local>` | SDK auth mode (default `auto`). |
| `--model <name>` | Model override for `run` (default: runtime/account default model; non-empty, trimmed). Useful when your saved default is a custom model endpoint. |
| `--mock` | Synthetic mock loop; mutually exclusive with `run`. |
| `--help`, `-h` | Print help and exit `0`. |

- **Flags before/after `run`:** flags work before or after `run` and interleave with prompt words, as `--flag value` or `--flag=value`. Only the first bare `run` switches to run mode; a later `run` word is prompt text. Non-flag words before `run` throw `Unknown argument`.
- **`--` literal delimiter:** `--` stops flag parsing; all remaining tokens join the prompt verbatim (`pocket-qoder run "Summarize" -- "--json"`), never passed to a shell. Using `--` (or tokens after it) without `run` throws.
- Missing values, empty `--flag=`, space-separated values starting with `--`, unknown flags, `run` with an empty prompt, or `run` + `--mock` throw and exit nonzero. Without `run`, bridge runs servers until SIGINT/SIGTERM (clean exit `0`).

### Auth modes (`auto|token|local`)

Bridge always passes explicit `auth` to the SDK:

- **`token`:** requires non-blank `QODER_PERSONAL_ACCESS_TOKEN` (`accessTokenFromEnv()`); otherwise throws `Error('authMode "token" requires QODER_PERSONAL_ACCESS_TOKEN to be set')` → CLI exit `1`.
- **`local`:** `qodercliAuth()` (local Qoder CLI login).
- **`auto` (default):** non-blank `QODER_PERSONAL_ACCESS_TOKEN` → `accessTokenFromEnv()`, else `qodercliAuth()`. `onAuthExpired` sets `authExpired` and forces final `ERROR`.

### Mode B permission, session, and exit semantics

- **Isolation:** `permissionMode: 'default'`, `allowDangerouslySkipPermissions: false`, `allowedTools: []`, `settingSources: []`, `plugins: []`, `strictMcpConfig: true`, `includeHookEvents: false`, settings disabling bypass/YOLO modes, and 5 observational SDK hooks returning `{}`. Plugin HTTP hooks are **not** loaded in Mode B; no `readline` fallback.
- **Fail-closed `canUseTool`:** `deny` on invalid input, closed bridge, abort, no phone, timeout, channel error, `DEFER`, malformed outcome, or invalid/missing `AskUserQuestion` answers. Valid answers return `allow` with `updatedInput.answers`.
- **Timer note:** `--approval-timeout` sets `BridgeService.approvalTimeoutMs` (its timer returns `DENY` for `AGENT_SDK`); `sdk-runner.ts` inner `canUseTool` race timer defaults to 120 s because CLI `run` does not pass `deps.approvalTimeoutMs`.
- **Interrupt binding:** `canInterrupt: true` and session interrupt handler register **only** on runtime `system/init` or `result.session_id` — no pre-init phantom session. `interrupt_session` aborts active `canUseTool` controllers and calls `q.interrupt()`.
- **SDK `ERROR` and nonzero exit:** `runSdk` returns `'SUCCESS' | 'ERROR'`. CLI exits `0` **only** on `'SUCCESS'`, `1` on `'ERROR'` or thrown error. `'SUCCESS'` requires no throw, `!authExpired`, `!stopRequested`, `!hostClosed`, un-aborted query signal, and final `result` with `subtype === 'success'` and `is_error === false`. CLI `run` calls SDK `shutdownDaemon()` (bounded 5 s race) in `finally` after `runSdk` so the shared daemon child does not keep the Node process alive after completion.
  - **User stop** from phone → `session_result` `ERROR` (`Stopped by user from Pocket Qoder`) + CLI exit `1`.
  - **Host bridge close** (`closedSignal`) → aborts active `canUseTool` controllers and `queryAbortController` → `session_result` `ERROR` (`Host bridge closed before completion`) + CLI exit `1`.

## Bridge protocol essentials

- **WS close codes (after HTTP 101 upgrade; 750 ms terminate fallback):** `4403` (`Origin` header present), `4401` (bad/missing pair token via `?token=` or Bearer), `1013` (bridge closing), `4409` (second controller). Non-upgrade HTTP to WS port gets `426`. On accept bridge sends `session_snapshot` (`sessionId: "*"`). Single active controller; `dropController` denies (`AGENT_SDK`) or defers (`HTTP_HOOKS`/`MOCK`) all pending.
- **Liveness and heartbeats (15 s / 45 s):** the Android phone (`HEARTBEAT_INTERVAL_MS = 15_000L`) sends upstream app `heartbeat` (`{type:"heartbeat", sessionId:"*", timestamp}`) every **15 s** (and immediately on socket open and on foreground resume when already connected). The bridge app-liveness deadline is **45 s** (`heartbeatTimeoutMs` default `45000`, finite `> 0`; housekeeping tick `max(50, min(1000, floor(heartbeatTimeoutMs/4), floor(heartbeatIntervalMs/2)))` ms = `1000` ms at defaults): exceeding `heartbeatTimeoutMs` drops the controller (`'Companion heartbeat timed out'`) and terminates the socket. **Only schema-valid upstream JSON refreshes `controllerLastActivityAt`** — WS `pong` sets `pongAlive` only, and bridge WS protocol `ping` runs every `max(250, min(5000, floor(heartbeatTimeoutMs/2)))` ms (`5000` ms default), dropping/terminating if `!pongAlive`. Bridge also broadcasts a **downstream app `heartbeat`** (`sessionId: "*"`, validated by the same strict schema) every `heartbeatIntervalMs` (default `15000` ms, finite `> 0`) once `now - lastDownstreamHeartbeatAt >= heartbeatIntervalMs`; `lastDownstreamHeartbeatAt` initializes at accept so the first downstream beat is ~15 s after connect and after the initial `session_snapshot` (never ahead of the snapshot). Bridge sends no immediate reply to upstream `heartbeat` (`case 'heartbeat': return`). Android `ProtocolCodec` accepts downstream `heartbeat` (`sessionId == "*"` → `ServerHeartbeat`), and only non-null `ProtocolCodec.parseDownstream` results refresh `lastInboundAtMs` (invalid text or binary frames trigger immediate socket-dead handling); Android's inbound watchdog checks every `5_000` ms (`WATCHDOG_CHECK_INTERVAL_MS`) and on `monoMs() - lastInboundAtMs >= INBOUND_WATCHDOG_TIMEOUT_MS` (`45_000L`, 45 s) immediately runs `handleSocketDead` (closes socket `1000` `"Connection dead"`, status `"Reconnecting..."`, error `"Connection timed out. Reconnecting."`, schedules jittered backoff reconnect when still paired and foregrounded) — outbound sends never prove liveness.
- **Strict Zod `.strict()` schemas:** unknown keys rejected (packet ignored, liveness not refreshed). **Omit optional keys when absent — never `null`.** `capabilities` holds `{ canInterrupt, mode }` — **no** top-level `mode` or `updatedAt`. `sessionId` `"*"` for `heartbeat`/`session_snapshot`; timestamps integer ≥0.
- **Idempotency and settlement ACK:** pending entries live in a map and are **deleted on settle** (no tombstone map). Unknown/late `requestId` or mismatched `sessionId` decisions and invalid answers are ignored (schema-valid input still refreshes liveness). `settleEntries` sends **ONE `approval_dismissed` per settled pending card for ALL settled decisions/questions** — user `APPROVE` (`'Approved'`), `DENY` (trimmed reason or `'Denied from Pocket Qoder desk companion'`), question `DENY` cancel (`'Question cancelled by user'` fallback), and `question_answer` (`'Answered'`) pass `notifyDismiss: true, emitState: true` — **as well as** timeout (`'Approval timed out'`) and signal abort (`'Cancelled on host'`), which also use `true, true` so state rederives and emits. All dismissals are sent before `rederiveSessionApprovalState` and before resolving promises; timeout/abort `emitState: true` emits `agent_state` reverting to the next pending head state or `baseState` (clearing `activeTool` when restored `IDLE`). Other paths: `dismissSession` (`notifyDismiss: true, emitState: false`, then its own `IDLE` `agent_state`), `finishSession` (`true, false`, reason `'Session finished'`, then `agent_state` + `session_result`), hook dismissals (`true, false`, then hook state emission), `dropController` (`false, true` — controller already disconnected, state rederives, outcomes settle `DENY`/`DEFER`), `close()` (`false, false`, then `1013` close), and pre-enqueue `requestApproval` rejections (no entry added, no packets, immediate `terminationOutcome`). **Android FIFO + ACK:** `ApprovalOverlay` renders only `pendingApprovals.firstOrNull()`; a successful submit records `requestId` in `submittedRequestIds` (disabling controls and volume-key submits) while **keeping the card at the FIFO head until `approval_dismissed` arrives**, which removes it from both `pendingApprovals` and `submittedRequestIds` and advances to the next pending card. `actionType`: `BASH_COMMAND`, `FILE_EDIT`, `FILE_READ`, `FILE_SEARCH`, `WEB_ACCESS`, `MCP_TOOL`, `TOOL_CALL`.

### 18 HTTP hooks (including `CwdChanged`)

`hooks.json` and `SUPPORTED_HOOK_EVENTS` list the **exact same 18 events**:
`UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PermissionDenied`, `PostToolUse`, `PostToolUseFailure`, `SubagentStart`, `SubagentStop`, `TaskCreated`, `TaskCompleted`, `Notification`, `Stop`, `StopFailure`, `SessionStart`, `SessionEnd`, `QueryEnd`, `FileChanged`, `CwdChanged`.

- **Config shape:** outer `{ "hooks": { ... } }`, one matcher-free group `{ "hooks": [entry] }` per event, keys `type` (`"http"`), `url`, `headers` (`Authorization: Bearer ${POCKET_QODER_TOKEN}`), `allowedEnvVars` (`["POCKET_QODER_TOKEN"]`), `timeout` (`600` for `PermissionRequest`, `5` for the other 17). All 18 return `200` on valid input (`plugin-hooks-config.test.ts`).
- **HTTP gate order:** `Origin` → `403`, non-`/hooks/` → `404`, unsupported event → `404`, non-POST → `405`, bad hook Bearer → `401`, body >256 KiB → `413` / read >15 s → `408`, bad JSON/non-object/Zod or `hook_event_name` mismatch → `400`.
- **Payload rules:** `session_id` (1..256) required, `hook_event_name` must match URL if present (`looseObject` allows extras). Extras required: `prompt` (`UserPromptSubmit`), `tool_name` + `tool_input` (`PreToolUse`), `tool_name` (`PermissionRequest`/`PermissionDenied`/`PostToolUse`/`PostToolUseFailure`), `file_path` (`FileChanged`), **`old_cwd` AND `new_cwd` (`CwdChanged`)**.
- **Key behaviors:** `PermissionRequest` returns `hookSpecificOutput.decision` (`allow`/`deny`) or `200 {}` defer (cancels pending on `req` `aborted` / `res` `close` if `!writableFinished`). `Stop` sets tentative `agent_state` `SUCCESS` for 5 s (`celebrationMs` default 5000) then `IDLE` — **never** `finishSession`/`session_result`. `QueryEnd` `end_turn` → `finishSession` `SUCCESS` + `session_result`; `abort`/`cancelled`/`interrupted` → `IDLE` `Cancelled by user` (no `session_result`); `max_turns`/`error`/`repeated_tool_call_denied` → `ERROR` + `session_result`; unknown → `IDLE`. `StopFailure` → `finishSession` `ERROR` + `session_result`. `SessionEnd` → `IDLE`, dismisses pending, marks `ended` (pruned later). Subagent/task counts are Set sizes. `PermissionDenied` is a 2.5 s `ERROR` flash (never `retry`). `Notification` ignores `permission_prompt`, 5 s dedupe. `FileChanged` returns `{}` with **no `watchPaths`**. `CwdChanged` is telemetry-only (`200 {}`, updates `repoName` from `new_cwd`, preserves `capabilities`/interrupts/pending).
- **Narrow session allow (`supportsSessionAllow` / `addRules`):** only `type: "addRules"`, `behavior: "allow"`, `destination: "session"`, `toolName` matching current tool, and non-bare non-wildcard `ruleContent` (no `* ? [ ]` or control chars, ≤2000 chars). Mode B additionally requires `ruleContent.trim()` to equal a trimmed `toolInput` `command`/`file_path`/`notebook_path`/`path` string and rejects `{}`. `sessionAllowPreview` is **omitted** (never `null`) when unsupported; wildcards like `npm test:*` are rejected.

## Mock mode (test phone UI without Qoder)

```bash
npm run mock
```

Cycles mock `IDLE` → `THINKING` → `TOOL_EXEC` → `APPROVAL_NEEDED` (`mode: "MOCK"`, `canInterrupt: false`). Approve → `finishSession('SUCCESS')`; deny → `finishSession('ERROR')`; timeout/disconnect → `IDLE` defer.

## Packaging the bridge correctly

Never pack `.` or use `npm pack --prefix bridge` — **`npm pack` ignores `--prefix` for the target package** and packs CWD (root `pocket-qoder-monorepo`). Also, **`npm pack` does NOT run `prepublishOnly`**: per the official npm scripts docs, `prepublishOnly` runs only on `npm publish`, whereas `npm pack` runs only `prepack`, `prepare`, and `postpack` — and `bridge/package.json` defines none of those three. Build `bridge/dist` explicitly before packing.

```bash
# Dry-run verification: writes no tarball and runs no lifecycle scripts:
npm pack ./bridge --dry-run --ignore-scripts --json

# Real pack: build bridge explicitly first and create destination directory before packing:
npm run build:bridge
mkdir -p release-dist
npm pack ./bridge --pack-destination release-dist
```

- Packed result must be `name: "pocket-qoder"` (`0.1.0`, `license: MIT`, `files` `dist/**`, `LICENSE`, `package.json`, auto-included `README.md`), never `pocket-qoder-monorepo`. Archive root inside the `.tgz` is `package/`.
- Install from GitHub Release `.tgz` (verified locally): `npm install -g https://github.com/felixlix45/Pocket-Qoder/releases/download/v0.1.0/pocket-qoder-0.1.0.tgz` (or local `./pocket-qoder-0.1.0.tgz` into a project), then run `pocket-qoder --help`. GitHub Releases attach `.tgz` as an asset only; `release.yml` never publishes to npm, and `pocket-qoder` is currently **unpublished on npm** (`npm install -g pocket-qoder` / `npx pocket-qoder` from the registry will not work until npm publication is completed).

## Android local build and signing

Versions read from `android-client` Gradle files (authoritative): `minSdk 30`, `targetSdk 36`, `compileSdk 37` with `compileSdkMinor = 1` (platform `android-37.1`), AGP `9.5.3`, Compose compiler plugin `2.5.0`, Gradle `9.9.4`, Compose BOM `2026.12.00` (`ui` `1.13.1`, `material3` `1.5.0`). Build with **JDK 21** and Java 17 bytecode (`sourceCompatibility`/`targetCompatibility` `VERSION_17`; classfile major `61`). Unit tests run on both debug and release via `androidComponents.beforeVariants` (`enableUnitTest = true`) with Robolectric `4.18.1` `--add-opens` `jvmArgs` on all `Test` tasks; `lint { abortOnError = true; checkReleaseBuilds = true }`.

```bash
sdkmanager --sdk_root="$ANDROID_HOME" "platform-tools" "platforms;android-37.1"
cd android-client
chmod +x gradlew
bash ./gradlew assembleDebug assembleRelease assembleAndroidTest testDebugUnitTest testReleaseUnitTest lintDebug lintRelease --stacktrace
```

On Windows run `.\gradlew.bat ...` (or use root forwarders `npm run android:assembleDebug`, `npm run android:testDebugUnitTest`, `npm run android:lintDebug`, `npm run android:assembleRelease`, `npm run android:check`).

**Local emulator instrumentation QA (`PocketQoderGoldenTest`, runner `androidx.test.runner.AndroidJUnitRunner`):** CI compiles `assembleAndroidTest` and runs Robolectric unit tests but does not boot an emulator. To run on-device UI tests locally using official Android command-line tools (`sdkmanager` and `avdmanager` under `$ANDROID_HOME/cmdline-tools/latest/bin/`, `emulator` under `$ANDROID_HOME/emulator/`):

```bash
SDKMANAGER="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
AVDMANAGER="$ANDROID_HOME/cmdline-tools/latest/bin/avdmanager"
ADB="$ANDROID_HOME/platform-tools/adb"
"$SDKMANAGER" --sdk_root="$ANDROID_HOME" "platform-tools" "platforms;android-37.1" "emulator"
# List available system images and substitute an installed package id for "<system-image-package>":
"$SDKMANAGER" --sdk_root="$ANDROID_HOME" --list
"$AVDMANAGER" create avd -n pocket-qoder-qa -k "<system-image-package>" --device "pixel_4"
# Start the emulator in a separate terminal: "$ANDROID_HOME/emulator/emulator" -avd pocket-qoder-qa
"$ADB" wait-for-device
until [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; do sleep 2; done
(cd android-client && ./gradlew connectedDebugAndroidTest --stacktrace)
```

Signing env names: `app/build.gradle.kts` reads **only** these four variables — **`ANDROID_KEYSTORE_PATH`**, **`ANDROID_KEYSTORE_PASSWORD`**, **`ANDROID_KEY_ALIAS`**, **`ANDROID_KEY_PASSWORD`**. `hasReleaseSigning` is true only when all four are non-blank, and then Gradle checks `check(keystoreFile.isFile)` (a non-file `ANDROID_KEYSTORE_PATH` fails configuration rather than producing a fake signed APK). Without all four, local `assembleRelease` builds **unsigned** `app-release-unsigned.apk`, never debug-signed.

## CI and Release workflows

Both workflows use **only these 6 SHA-pinned official actions**, each with one short `# vX` comment and zero `${{ }}` inside `run:` scripts (passed via `env:`/`with:`):

- `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7`
- `actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7`
- `actions/setup-java@d1374f8ac74474200d16ef8ecee22c7ae7a51880 # v6`
- `gradle/actions/setup-gradle@34200a0beec884c862797c4cb3a7f0a9a0ce5c28 # v6`
- `actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7`
- `actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8`

Every workflow `run:` block starts with `set -euo pipefail` and passes GitHub context through `env:`/`with:` (zero `${{ ... }}` inside `run:` scripts).

### `ci.yml`

- Triggers `push`/`pull_request` to `main` and `workflow_dispatch`. Top-level and job-level `permissions: contents: read`, and **zero `secrets.` references** anywhere in the file (fork-safe).
- `bridge-and-plugin` on **Node `20.x` and `22.x`**: `npm ci --prefix bridge`, `npm run typecheck`, `npm run build:bridge`, `npm run test:bridge`, `npm run test:plugin`, `node bridge/dist/cli.js --help`, and `npm pack ./bridge --dry-run --ignore-scripts --json` assertion (`name === "pocket-qoder"`, `package.json`, `LICENSE`, `dist/cli.js` present).
- `android` (JDK 21 temurin, Node `22.x` for the bytecode check, `setup-gradle`, official `sdkmanager` installing `"platform-tools"` and `"platforms;android-37.1"` with pipefail-safe `--licenses`):
  - Generates an **ephemeral CI-only non-debug JKS** in `$RUNNER_TEMP` (`CN=Pocket Qoder CI Ephemeral,OU=CI,O=Pocket Qoder,C=US`, RSA 2048, random `openssl rand -hex 16` passwords, mode `600`, `::add-mask::` to logs) after `setup-java` and exports **only** the four `ANDROID_*` variables to `$GITHUB_ENV`. This key is CI-only — never production signing, never uploaded or shipped.
  - Runs `bash ./gradlew assembleDebug assembleRelease assembleAndroidTest testDebugUnitTest testReleaseUnitTest lintDebug lintRelease --stacktrace` (native debug + release builds, **androidTest compilation**, debug/release unit tests, `lintDebug`/`lintRelease`). It does not boot a hosted emulator; `connectedDebugAndroidTest` is run locally (runbook above).
  - Verifies `apksigner` on exact `app/build/outputs/apk/release/app-release.apk` (requires `^Verified using v[0-9]+ .*: true$`, rejects `CN=Android Debug`), verifies realpath-deduplicated main `com/pocketqoder` `.class` files across `debug` and `release` (excluding `unitTest`/`androidTest`/test-fixture/Robolectric paths and following symlinks safely) have classfile major `61`, and deletes the ephemeral keystore in `if: always()` cleanup.

### `release.yml`

- Triggers **only** `push` tags `v*` or `workflow_dispatch` with required string `inputs.tag`. Never runs on `main` pushes/PRs, never publishes to npm or pushes tags. Top-level and `build` job `permissions: contents: read`, only `release` publish job `contents: write`. `concurrency` serializes per tag with `cancel-in-progress: false`.
- **Exact existing tag commit:** validates `v?*` tag charset (`[A-Za-z0-9._-]`, ≤200 chars, no `..` or trailing dot, `git check-ref-format`); checks out `ref: refs/tags/${{ steps.validate.outputs.tag }}` (`fetch-depth: 0`, `persist-credentials: false`), fetches `refs/tags/<tag>` from `origin`, and verifies `git rev-parse HEAD` == `git rev-parse --verify "refs/tags/<tag>^{commit}"` == remote `gh api repos/<repo>/commits/<tag> --jq .sha`. That verified commit is exported as `BUILT_SHA` (never the workflow run's default-branch commit).
- **Signing secret gate ordering (`keytool` after JDK setup):** a pure-bash non-blank presence gate for repository secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` runs **before** `setup-java` (no `keytool` needed). Immediately after `setup-java` (JDK 21 temurin), the keystore is base64-decoded under `umask 077` to a `.part` file, checked non-empty, `mv`'d to `$RUNNER_TEMP/pocket-qoder-release.keystore` (`chmod 600`), and validated with `keytool -list -keystore ... -storepass ... -alias ...` before `ANDROID_KEYSTORE_PATH` is added to `$GITHUB_ENV`. **No debug fallback.**
- **Build & verify:** JDK 21, `sdkmanager` `"platform-tools"` + `"platforms;android-37.1"`, Node `22.x` (`npm ci --prefix bridge`, typecheck, bridge + plugin tests, explicit `npm run build:bridge`, CLI `--help`, pack dry-run check), `mkdir -p release-dist` then `npm pack ./bridge --pack-destination release-dist` (exactly one `pocket-qoder-*.tgz`, monorepo `.tgz` rejected). Plugin zip is built by a pure-Node deterministic ZIP writer (`release-dist/pocket-qoder-plugin-<tag>.zip`, `.qoder-plugin/plugin.json` and `hooks/hooks.json` at archive root, symlinks/secrets/`node_modules` excluded, round-trip inflate check). Gradle runs `assembleRelease assembleAndroidTest testDebugUnitTest testReleaseUnitTest lintDebug lintRelease --stacktrace` with only the four `ANDROID_*` signing env vars (`ANDROID_KEYSTORE_PATH` inherited from `$GITHUB_ENV`). `apksigner` verifies exact `app-release.apk` before copying to `pocket-qoder-<tag>-universal.apk`. `SHA256SUMS.txt` covers exactly the 3 assets and `release-dist` is asserted to hold **exactly those 4 regular files** before `upload-artifact`. Keystore files are removed in `if: always()` cleanup.
- **Publish (`gh` CLI, `GH_TOKEN: ${{ github.token }}`):** downloads staging artifacts, verifies exact 4 regular files and `sha256sum -c`, and checks remote tag commit `gh api repos/<repo>/commits/<tag> --jq .sha == BUILT_SHA`. For an existing GitHub Release it also requires `.tagName` from `gh release view --json tagName` to equal `TAG` and **re-verifies remote tag commit == `BUILT_SHA` immediately before `gh release upload --clobber`** (it never inspects a release's branch target field, which is commonly `main` even when the tag points elsewhere). Otherwise it runs `gh release create "$TAG" "${artifacts[@]}" --repo "$REPO" --title "Pocket Qoder $TAG" --generate-notes --verify-tag` with **no target override**. Attaches exactly 4 files: `pocket-qoder-<tag>-universal.apk`, `pocket-qoder-<version>.tgz`, `pocket-qoder-plugin-<tag>.zip`, and `SHA256SUMS.txt`.

Maintainer-only secret setup (run locally by maintainer; `.gitignore` ignores `*.jks`, `*.keystore`, `*.jks.base64`, `*.keystore.base64`, `*.pem`, and `.env*`):

```bash
base64 -w0 path/to/release.jks > release.jks.base64   # macOS: base64 -i path/to/release.jks -o release.jks.base64
gh secret set ANDROID_KEYSTORE_BASE64 < release.jks.base64
gh secret set ANDROID_KEYSTORE_PASSWORD
gh secret set ANDROID_KEY_ALIAS
gh secret set ANDROID_KEY_PASSWORD
```

## Local checks, ignores, and license

```bash
npm ci --prefix bridge
npm run typecheck
npm run test:bridge
npm run test:plugin
npm test
npm run build:bridge
node bridge/dist/cli.js --help
npm pack ./bridge --dry-run --ignore-scripts --json
```

`.gitignore` ignores `.tmp-research/`, `.env*` (except `.env.example`), `*.token`, `secrets/`, key/keystore files and base64 keystore exports (`*.jks`, `*.keystore`, `*.jks.base64`, `*.keystore.base64`, `*.p12`, `*.pfx`), `local.properties`, `node_modules/`, `dist/`, Gradle/build outputs, `*.apk`, `*.aab`, `*.tgz`, `release-dist/`, and local `.qoder*` dirs, while un-ignoring `gradlew`, `gradlew.bat`, `gradle/wrapper/**`, and `.qoder-plugin/**`.

Further details: [`pocket_qoder_agent_handoff_document.md`](pocket_qoder_agent_handoff_document.md) and [`plugin/README.md`](plugin/README.md). Primary public docs: [Qoder Hooks](https://docs.qoder.com/cli/hooks-reference.md), [Qoder Plugins](https://docs.qoder.com/cli/plugins.md), [SDK auth](https://docs.qoder.com/cli/sdk/authentication.md), [SDK permissions](https://docs.qoder.com/cli/sdk/permissions.md), [SDK session control](https://docs.qoder.com/cli/sdk/session-control.md), [`@qoder-ai/qoder-agent-sdk`](https://www.npmjs.com/package/@qoder-ai/qoder-agent-sdk), [npm scripts lifecycle](https://docs.npmjs.com/cli/v11/using-npm/scripts), [npm pack](https://docs.npmjs.com/cli/v11/commands/npm-pack), [Android `sdkmanager`](https://developer.android.com/tools/sdkmanager), [Android `avdmanager`](https://developer.android.com/tools/avdmanager), and [Android emulator command line](https://developer.android.com/studio/run/emulator-commandline). Licensed under **MIT** (`LICENSE`).
