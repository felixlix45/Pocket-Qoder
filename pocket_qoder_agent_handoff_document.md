# Pocket Qoder — Engineering Contract and Handoff

Concise cross-component reference. Operator instructions live in [`README.md`](README.md); plugin hook setup lives in [`plugin/README.md`](plugin/README.md). Source files and Gradle files are authoritative when prose differs.

## 1. Authoritative source map

| Area | Authoritative files |
| --- | --- |
| CLI flags, server startup, mock loop | `bridge/src/cli.ts` |
| HTTP hooks, WS server, queue, settlement | `bridge/src/service.ts`, `bridge/src/schemas.ts` |
| Risk, action type, session-allow filtering | `bridge/src/permissions.ts` |
| Smart NIC selection and pairing URI | `bridge/src/network.ts` |
| Agent SDK runner and auth | `bridge/src/sdk-runner.ts` |
| Plugin manifest and hooks | `plugin/.qoder-plugin/plugin.json`, `plugin/hooks/hooks.json` |
| Android SDK and dependency versions | `android-client/app/build.gradle.kts`, `android-client/build.gradle.kts` |
| Android state, transport, pairing store | `android-client/app/src/main/java/com/pocketqoder/` |
| CI and release pipelines | `.github/workflows/ci.yml`, `.github/workflows/release.yml` |

## 2. Operating modes

- **Mode A (`HTTP_HOOKS`, `canInterrupt: false`):** Qoder CLI HTTP hooks POST to `http://127.0.0.1:8788/hooks/<Event>`. `PermissionRequest` blocks synchronously while a paired phone is connected. With no phone, phone disconnect, controller drop, timeout (default 120 s, `< 600` s), or bridge shutdown, it returns `200 {}` (defer to terminal prompt). It never fails closed in Mode A.
- **Mode B (`AGENT_SDK`, `canInterrupt: true` after runtime init):** `pocket-qoder run "<prompt>"` runs `@qoder-ai/qoder-agent-sdk@1.0.63` with `canUseTool` and brokers approvals/questions through the bridge. `--model <name>` overrides `queryOptions.model` (otherwise runtime/account default model is used; `settingSources: []` still applies). It fails closed (`deny`) on offline phone, timeout, abort, bridge close, `DEFER`, or invalid answers. Plugin HTTP hooks are not loaded in Mode B. CLI `run` calls `shutdownSdkRuntime()` (SDK `shutdownDaemon()` with bounded 5 s race) in `finally` so the daemon child does not keep the CLI process alive.
- **Mock (`MOCK`, `canInterrupt: false`):** `npm run mock` cycles `IDLE` → `THINKING` → `TOOL_EXEC` (`activeSubagents: 2`) → `APPROVAL_NEEDED` → `SUCCESS`/`ERROR`/`IDLE` over the real bridge servers.

## 3. Tokens, admission, and close codes

- Two separate secrets, each ≥16 chars (default random 64-hex per process when env unset/empty):
  - `POCKET_QODER_TOKEN`: HTTP hook Bearer on `127.0.0.1:8788` (only loopback bind allowed).
  - `POCKET_QODER_PAIR_TOKEN`: phone WebSocket token on `0.0.0.0:8787` (query `?token=` or Bearer header). Never put it in hook headers.
- Phone WS upgrades reject browser `Origin` with `4403`, bad/missing token with `4401`, second controller with `4409`; bridge shutdown closes with `1013` (bounded 750 ms terminate fallback). Non-upgrade HTTP on WS port gets `426`.
- Liveness: phone sends schema-valid upstream `heartbeat` (`sessionId: "*"`) every 15 s and on open/foreground. Bridge app-liveness deadline is 45 s (WS `pong` does not refresh app liveness; only schema-valid upstream JSON does). Bridge broadcasts downstream `heartbeat` (`sessionId: "*"`) every 15 s; Android inbound watchdog (5 s check interval, 45 s timeout) treats timeout or invalid frames as socket-dead and reconnects with jittered backoff when paired and foregrounded.

## 4. Wire invariants and settlement ACK

- All WS packets use strict Zod `.strict()` schemas: unknown keys rejected, optional keys omitted rather than `null`, `capabilities` is `{ canInterrupt, mode }` (no top-level `mode` or `updatedAt`).
- Bridge sends `session_snapshot` (`sessionId: "*"`) immediately after accept with active sessions, `capabilities`, and current `pendingApprovals`.
- Pending entries live in `Map<requestId, PendingApproval>` and are deleted on settle. Late/duplicate/wrong-session decisions and invalid answers are ignored.
- Every settled card emits exactly one `approval_dismissed` (`Approved`, deny reason, `Answered`, `Approval timed out`, `Cancelled on host`, etc.) before state rederivation and before resolving the host waiter. Controller drop and session-finish paths handle dismissal batches per `service.ts`.
- Android renders `pendingApprovals.firstOrNull()`. Submitting marks the `requestId` in `submittedRequestIds` (disabling buttons and volume keys) while keeping the card at FIFO head until its matching `approval_dismissed` arrives.
- `agent_state` state enum: `IDLE | THINKING | TOOL_EXEC | APPROVAL_NEEDED | QUESTION_NEEDED | SUCCESS | ERROR`. Pending-head state cannot be overwritten by sibling telemetry updates.

## 5. Approvals, session allow, questions, and hooks

- `actionType`: `BASH_COMMAND | FILE_EDIT | FILE_READ | FILE_SEARCH | WEB_ACCESS | MCP_TOOL | TOOL_CALL`.
- `supportsSessionAllow` is true only for narrow `addRules` suggestions (`behavior: "allow"`, `destination: "session"`, matching `toolName`, non-wildcard `ruleContent`); Mode B additionally requires exact match to the input's command/path string. When unsupported, `sessionAllowPreview` is omitted.
- `AskUserQuestion` (`toolName === "AskUserQuestion"` in Mode B) sends `question_required`; answering requires an exact `answers` object keyed by every question text with non-blank values. SDK allow returns `updatedInput` containing original `questions` plus `answers` and `toolUseID: context.toolUseID`.
- `hooks.json` has outer `{ "hooks": { ... } }` and subscribes 18 events with `Authorization: Bearer ${POCKET_QODER_TOKEN}` and `allowedEnvVars: ["POCKET_QODER_TOKEN"]`. `PermissionRequest` timeout is `600` s; the other 17 are `5` s.
- Hook HTTP gate order: `Origin` (`403`) → non-`/hooks/` (`404`) → unsupported event (`404`) → non-POST (`405`) → bad Bearer (`401`) → body size/time (`413`/`408`) → bad JSON/Zod or `hook_event_name` mismatch (`400`).
- Required hook extras beyond `session_id` and `hook_event_name`: `prompt` (`UserPromptSubmit`), `tool_name` + `tool_input` (`PreToolUse`), `tool_name` (`PermissionRequest`, `PermissionDenied`, `PostToolUse`, `PostToolUseFailure`), `file_path` (`FileChanged`), `old_cwd` and `new_cwd` (`CwdChanged`).
- Hook semantics: `PermissionRequest` returns `hookSpecificOutput.decision` or `200 {}`; HTTP abort/`close` before finish removes its pending card. `Stop` is a 5 s tentative `SUCCESS` flash → `IDLE` (no `session_result`). `QueryEnd` handles terminal `session_result` by reason. `CwdChanged` updates `repoName` only and preserves pending approvals/capabilities. `FileChanged` returns `{}` without `watchPaths`.
- Mode B `canUseTool` allow echoes `updatedInput` and `toolUseID`; deny uses `interrupt: true` only for explicit Deny & Stop. SDK `ERROR`, user STOP, and host-close map CLI exit to `1`; only clean `SUCCESS` maps to `0`. SDK session interrupt registers on runtime `system/init` or `result.session_id` (no pre-init phantom session).

## 6. Android client contracts

- Native Jetpack Compose only (CameraX `PreviewView` via `AndroidView` interop is allowed). `minSdk = 30`, `targetSdk = 36`, `compileSdk = 37`, `compileSdkMinor = 1` (needs platform `platforms;android-37.1`), AGP `9.5.3`, Kotlin Compose plugin `2.5.0`, JDK 21 build with Java 17 bytecode (`major 61`).
- Compose BOM `2026.12.00` (`ui` `1.13.1`) with `material3:1.5.0`. Keep dependencies on latest mutually compatible stable releases.
- Cleartext `ws://` permitted via `res/xml/network_security_config.xml` for LAN pairing; `OkHttpWsTransport` normalizes `ws`→`http` and `wss`→`https` before `toHttpUrl()`. Browser-like `Origin` headers must not be added by the phone client.
- Pairing URI: `pocketqoder://pair?url=<wsUrl>&token=<pairToken>` via raw `buildPairingUri` interpolation (default 64-hex tokens are unambiguous; custom tokens with `&`, `#`, `%` are not). Android `PairingParser` percent-decodes values once and validates `ws`/`wss` URL and token rules.
- Pairing config persists in Keystore-backed `EncryptedPairingStore` (AES-GCM, key-loss wipe path). Kiosk locks landscape sensor orientation, immersive sticky bars, keep-screen-on, `#000000` OLED theme, burn-in offset shift, battery %/temperature pill (amber above 40°C), and idle brightness dimming (0.05 after 5 min `IDLE`, wakes on state/approval events).
- Hardware volume keys intercept only while an active approval card is displayed and not awaiting ACK: Volume Up → `APPROVE`, Volume Down → `DENY`. Otherwise normal media volume applies. Never use Soli APIs.

## 7. Build, CI, and release contract

- Correct pack command from repo root is `npm pack ./bridge` (never `--prefix bridge` or `.`). `npm pack` does not run `prepublishOnly`; build `bridge/dist` first. GitHub Releases attach `.tgz` only; workflows never run `npm publish`.
- Release signing reads only `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. All four required together; otherwise local `assembleRelease` yields unsigned `app-release-unsigned.apk` (never debug-signed). Non-file keystore path fails configuration.
- Workflows use 6 SHA-pinned official actions, read-only top-level permissions (`contents: write` only on the `release` publish job), no `secrets.` in `ci.yml`, no `${{ }}` inside `run:` scripts, and `set -euo pipefail` first in every `run:` block.
- Both workflows install `"platform-tools"` and `"platforms;android-37.1"` on JDK 21 (`temurin`) so `compileSdk = 37` + `compileSdkMinor = 1` resolves.
- `ci.yml` (push/PR `main` and manual dispatch) runs bridge Node `20.x`/`22.x` checks, ephemeral CI keystore signing, Android assemble/unit/lint tasks, `apksigner` verification, and Java 17 major-61 bytecode check. It does not boot an emulator.
- `release.yml` triggers only on `v*` tag push or `workflow_dispatch` with an existing `tag`. It checks out `refs/tags/<tag>`, verifies local HEAD == dereferenced tag commit == `gh api` remote commit SHA, validates signing secrets and `keytool` after `setup-java`, stages exactly signed universal APK + bridge `.tgz` + plugin-root ZIP + `SHA256SUMS.txt` (4 regular files), and publishes via `gh release create ... --verify-tag` or checksum/SHA-verified `gh release upload --clobber`. Manual dispatch builds the tag commit, never `github.sha`.

## 8. Local verification commands

Run from repository root (no `npm run build:bridge` needed for `npm test` because bridge tests use `tsx`):

```bash
npm run typecheck
npm run build:bridge
npm test
qodercli plugins validate ./plugin
node bridge/dist/cli.js --help
npm pack ./bridge --dry-run --ignore-scripts --json
```

Android (JDK 21, platform `android-37.1` installed; target a specific emulator serial when a physical phone is also attached):

```bash
cd android-client
./gradlew help
./gradlew build --dry-run
./gradlew assembleDebug assembleDebugAndroidTest assembleRelease testDebugUnitTest testReleaseUnitTest lintDebug lintRelease
ANDROID_SERIAL=emulator-5554 ./gradlew connectedDebugAndroidTest
```

## 9. Verification boundary

Locally verified (see `README.md` Status for the latest dated run): bridge typecheck/build, 93 bridge tests, 9 plugin tests, `qodercli plugins validate`, pack dry-run, Android debug/release assembly and androidTest compilation, 57 debug + 57 release unit tests, 0-error lint, Java 17 main bytecode, and 15 `PocketQoderGoldenTest` instrumentation tests on an API 36 emulator, plus a mock-bridge WebSocket approval/question round-trip on emulator. GitHub-hosted `ci.yml` on push to `main` (Node 20/22 bridge jobs and Android job) is green. Live Mode A (`qodercli` 1.2.6 with `--plugin-dir`, `Kimi-K3.2-Flash`) passed end-to-end on an API 36 emulator via Volume Up key approval, command marker execution, card dismissal, and CLI exit `0`, alongside HTTP offline `200 {}` fallback and `401` auth checks.

Live Mode B also passed end-to-end on an API 36 emulator with `--model Kimi-K3.2-Flash` and local `qodercliAuth()`: Bash `canUseTool` approval → `Approve` → marker `PQ_MODEB_APPROVED` written → exit `0` (2.0 s process exit after bridge completion); `AskUserQuestion` single-select chip `Alpha Option` → `question_answer` → model summary `Alpha Option` → exit `0` (1.5 s); approved 60 s `node -e` timer running → HUD `STOP` (`interrupt_session`) → `Stopped by user from Pocket Qoder` in 4.5 s → exit `1` (2.0 s process exit); pending card `Deny & Stop` → abort in 2.2 s (`Task failed (error_during_execution): Operation aborted`) → exit `1`. Bridge tests cover these paths (93 bridge + 9 plugin tests locally).

GitHub Release `v0.1.0` was built and published green by `release.yml` (signed APK, bridge `.tgz`, plugin `.zip`, `SHA256SUMS.txt`), then re-verified locally after download (checksums, production cert `apksigner` v2 signature, plugin zip root entries). On a physical Pixel 4 (`USB adb reverse`, `ws://127.0.0.1:8787`), verified with signed release APK: optical `Scan QR` pairing, physical Volume Up approval (marker command executed, exit `0`), physical Volume Down denial (marker not created, exact deny message), Keystore pairing persistence across force-stop/cold restart (~1 s reconnect), live battery/temp pill, and multi-minute connection liveness. Also generated a 48.2 s 1920×1080 H.264 + AAC demo video composited from real Pixel 4 screen captures and synchronized live terminal transcript (audio mixed from app WAV assets).

Not verified / incomplete unless explicitly completed later: pure Wi-Fi LAN `ws://` from Pixel 4 on the test PC (TCP port unreachable from phone despite firewall allow rule; `adb reverse` verified), Tailscale/Doze and long burn-in/thermal soaks, persistent user-global plugin installation, and npm registry publication (`pocket-qoder` remains unpublished on npm; `bridge/README.md` documents `.tgz` install until published). Do not claim these as complete without fresh runs.
