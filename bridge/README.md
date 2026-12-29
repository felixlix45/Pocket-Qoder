# pocket-qoder

Host bridge for **Pocket Qoder** — a LAN WebSocket + loopback HTTP-hooks bridge that turns an Android phone into an ambient pixel-art desk companion and tactile approval gate for Qoder CLI and Agent SDK sessions.

Full documentation, Android APK downloads, and the Qoder CLI plugin live in the monorepo: [felixlix45/Pocket-Qoder](https://github.com/felixlix45/Pocket-Qoder).

## Quick start (bridge daemon + HTTP hooks plugin)

Requires **Node.js >= 20** and Qoder CLI with the companion `plugin/` directory from the repository or GitHub Release zip.

Install from the GitHub Release bridge tarball (or from source in this repo). The package is not yet published to the npm registry, so `npx pocket-qoder` / `npm install -g pocket-qoder` from npm will not resolve until npm publication is completed.

```bash
# Install bridge globally from GitHub Release .tgz:
npm install -g https://github.com/felixlix45/Pocket-Qoder/releases/download/v0.1.0/pocket-qoder-0.1.0.tgz
pocket-qoder

# Or run from source (monorepo root):
npm ci --prefix bridge
npm run build:bridge
npm start
```

At startup the bridge prints:

- WebSocket bind (`0.0.0.0:8787`) and a QR pairing URI `pocketqoder://pair?url=...&token=...` for the Android app.
- Loopback HTTP hook endpoint `http://127.0.0.1:8788/hooks/<Event>` and a `POCKET_QODER_TOKEN` export line.

Load the plugin in Qoder CLI with `--plugin-dir /path/to/plugin` (or install it) and allow `http://127.0.0.1:8788/hooks/*` (or the 18 exact URLs) in `allowedHttpHookUrls`. Export the **same** `POCKET_QODER_TOKEN` to the bridge and Qoder CLI processes so hook auth survives bridge restarts.

### Tokens (two separate secrets)

- `POCKET_QODER_TOKEN` — Bearer token for loopback HTTP hooks on `127.0.0.1:8788`.
- `POCKET_QODER_PAIR_TOKEN` — pairing token for phone WebSocket connections on port `8787` (embedded in the QR URI).

Both default to random 64-hex values per process unless set via env; non-empty values shorter than 16 characters are rejected. Keep `ws://` on trusted LAN/Tailscale only — do not expose port `8787` to the public internet.

## Modes

| Command | Purpose |
| --- | --- |
| `pocket-qoder` | Bridge for Mode A (Qoder CLI HTTP hooks). Non-fail-closed: no phone / disconnect / timeout returns `200 {}` defer to terminal prompt. |
| `pocket-qoder --mock` | Scripted mock loop (`IDLE` → `THINKING` → `TOOL_EXEC` → `APPROVAL_NEEDED` → `SUCCESS`/`ERROR`) using the real WebSocket/HTTP servers; no Qoder model calls. |
| `pocket-qoder run "<prompt>"` | Mode B supervised `@qoder-ai/qoder-agent-sdk` run with fail-closed `canUseTool` approvals, `AskUserQuestion` chips, and phone `STOP` interrupt. |

Common flags (work before or after `run`; `--` ends flag parsing):

- `--ports <ws,http>` (default `8787,8788`), `--host <ip>` (advertised QR host override for Tailscale/VPN), `--approval-timeout <sec>` (default `120`, `< 600`).
- `--cwd <dir>` (working directory for `run`), `--auth-mode <auto|token|local>` (`token` needs `QODER_PERSONAL_ACCESS_TOKEN`; `auto` falls back to local `qodercli` login via `qodercliAuth()`).
- `--model <name>` (optional model override for `run`, e.g. `--model Kimi-K3.2-Flash` if your saved default model is a custom endpoint).

## Programmatic API

```ts
import { BridgeService } from 'pocket-qoder/service';
```

Subpath exports: `pocket-qoder` (root helpers), `pocket-qoder/service`, `pocket-qoder/permissions`. MIT license.
