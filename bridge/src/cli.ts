#!/usr/bin/env node
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMock } from './mock.js';
import { BridgeService } from './service.js';
import type { AuthMode } from './sdk-runner.js';

const require = createRequire(import.meta.url);

interface QrcodeTerminalLike {
  generate(
    input: string,
    opts?: { small?: boolean },
    callback?: (qrcode: string) => void,
  ): string | void;
}

export interface CliArgs {
  help: boolean;
  mock: boolean;
  run: boolean;
  prompt?: string;
  host?: string;
  wsPort: number;
  hookPort: number;
  approvalTimeoutMs: number;
  cwd?: string;
  authMode?: AuthMode;
  model?: string;
}

export const HELP_TEXT = `pocket-qoder — Pocket Qoder desk companion bridge

Usage:
  pocket-qoder [options]                 Start the bridge (HTTP hooks + phone WebSocket)
  pocket-qoder --mock [options]          Run a scripted mock session that waits for phone approvals
  pocket-qoder run <prompt> [options]    Run an Agent SDK session with the given prompt (flags may precede or follow run)
  pocket-qoder --help, -h                Show this help

Options:
  --mock                    Enable mock demo mode (waits for real phone decisions)
  --host <ip|hostname>      Host/IP advertised in the QR code (bind stays 0.0.0.0; default: auto-detect LAN/Tailscale)
  --ports <ws,http>         Comma-separated WebSocket and hook ports (default: 8787,8788; 0 picks an ephemeral port)
  --approval-timeout <sec>  Approval timeout in seconds, > 0 and < 600 (default: 120; CLI hook timeout is 600s)
  --cwd <dir>               Working directory for "run <prompt>" (default: current directory)
  --auth-mode <mode>        Auth mode for "run": auto, token, or local (default: auto)
  --model <name>            Model override for "run" (default: runtime/account default model)
  -h, --help                Show this help

Prompt delimiter:
  Put -- before prompt words that start with "-" (e.g. pocket-qoder run fix bug -- --force).

Environment:
  POCKET_QODER_TOKEN        Hook bearer token (random per process if unset; set a fixed value to keep across restarts)
  POCKET_QODER_PAIR_TOKEN   Phone pairing token (random per process if unset; set a fixed value to avoid re-pairing on restart)

Security notes:
  - Hooks bind strictly to 127.0.0.1 and require Authorization: Bearer <hook token>.
  - Phone WebSocket binds 0.0.0.0, requires a separate pairing token, rejects browser Origins,
    and allows exactly one controlling phone at a time.
  - Hook tokens are never written to normal logs; they appear only in the setup instructions below.
`;

function readFlagValue(argv: string[], index: number, flag: string): string {
  const token = argv[index]!;
  const eqIndex = token.indexOf('=');
  if (eqIndex !== -1) {
    const inline = token.slice(eqIndex + 1);
    if (!inline) throw new Error(`Flag ${flag} requires a value`);
    return inline;
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`Flag ${flag} requires a value`);
  }
  return next;
}

function parsePort(value: string, label: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new Error(`${label} must be an integer port between 0 and 65535 (got "${value}")`);
  }
  const port = Number.parseInt(value.trim(), 10);
  if (port < 0 || port > 65535) {
    throw new Error(`${label} must be between 0 and 65535 (got "${value}")`);
  }
  return port;
}

export function parseCliArgs(argv: string[]): CliArgs {
  const result: CliArgs = {
    help: false,
    mock: false,
    run: false,
    wsPort: 8787,
    hookPort: 8788,
    approvalTimeoutMs: 120_000,
  };

  const promptParts: string[] = [];
  let literalOnly = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;

    if (literalOnly) {
      if (!result.run) {
        throw new Error(`Unknown argument "${token}". Run pocket-qoder --help for usage.`);
      }
      promptParts.push(token);
      continue;
    }
    if (token === '--') {
      literalOnly = true;
      continue;
    }
    if (token === 'run' && !result.run) {
      result.run = true;
      continue;
    }
    if (!token.startsWith('-') || token === '-') {
      if (result.run) {
        promptParts.push(token);
        continue;
      }
      throw new Error(`Unknown argument "${token}". Run pocket-qoder --help for usage.`);
    }

    const flagName = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;

    switch (flagName) {
      case '--help':
      case '-h':
        result.help = true;
        break;
      case '--mock':
        result.mock = true;
        break;
      case '--host': {
        const value = readFlagValue(argv, i, '--host');
        if (!token.includes('=')) i++;
        result.host = value;
        break;
      }
      case '--ports': {
        const value = readFlagValue(argv, i, '--ports');
        if (!token.includes('=')) i++;
        const parts = value.split(',').map((p) => p.trim());
        if (parts.length !== 2 || parts.some((p) => p.length === 0)) {
          throw new Error(`--ports expects two comma-separated ports like 8787,8788 (got "${value}")`);
        }
        result.wsPort = parsePort(parts[0]!, 'WebSocket port');
        result.hookPort = parsePort(parts[1]!, 'Hook port');
        break;
      }
      case '--ws-port': {
        const value = readFlagValue(argv, i, '--ws-port');
        if (!token.includes('=')) i++;
        result.wsPort = parsePort(value, '--ws-port');
        break;
      }
      case '--hook-port': {
        const value = readFlagValue(argv, i, '--hook-port');
        if (!token.includes('=')) i++;
        result.hookPort = parsePort(value, '--hook-port');
        break;
      }
      case '--approval-timeout': {
        const value = readFlagValue(argv, i, '--approval-timeout');
        if (!token.includes('=')) i++;
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds <= 0 || seconds >= 600) {
          throw new Error(`--approval-timeout must be a number of seconds > 0 and < 600 (got "${value}")`);
        }
        result.approvalTimeoutMs = Math.round(seconds * 1000);
        break;
      }
      case '--cwd': {
        const value = readFlagValue(argv, i, '--cwd');
        if (!token.includes('=')) i++;
        result.cwd = value;
        break;
      }
      case '--auth-mode': {
        const value = readFlagValue(argv, i, '--auth-mode');
        if (!token.includes('=')) i++;
        if (value !== 'auto' && value !== 'token' && value !== 'local') {
          throw new Error(`--auth-mode must be auto, token, or local (got "${value}")`);
        }
        result.authMode = value;
        break;
      }
      case '--model': {
        const value = readFlagValue(argv, i, '--model');
        if (!token.includes('=')) i++;
        if (!value.trim()) throw new Error(`--model requires a non-empty model name (got "${value}")`);
        result.model = value.trim();
        break;
      }
      default:
        throw new Error(`Unknown argument "${token}". Run pocket-qoder --help for usage.`);
    }
  }

  if (result.run && !result.help) {
    const prompt = promptParts.join(' ').trim();
    if (!prompt) {
      throw new Error('Usage: pocket-qoder run <prompt> — prompt must not be empty');
    }
    result.prompt = prompt;
  }

  if (result.run && result.mock) {
    throw new Error('Choose either "run <prompt>" or "--mock", not both');
  }

  return result;
}

export type RunSdkStatus = 'SUCCESS' | 'ERROR';

type RunSdkFunction = (
  service: BridgeService,
  prompt: string,
  options: { cwd: string; authMode?: AuthMode; model?: string },
) => Promise<RunSdkStatus>;

function printSetupInstructions(service: BridgeService): void {
  const wsUrl = service.wsUrl;
  const uri = service.pairingUri;
  const hookBase = service.hookUrl;

  process.stdout.write('\n=== Pocket Qoder Bridge ===\n');
  process.stdout.write(`WebSocket bound on ws://0.0.0.0:${service.wsPort} (advertised: ${wsUrl})\n`);
  process.stdout.write(`Hook endpoint (loopback only): ${hookBase}/hooks/<Event>\n\n`);

  const qrcodeTerminal = require('qrcode-terminal') as QrcodeTerminalLike;
  qrcodeTerminal.generate(
    uri,
    { small: true },
    (code) => {
      process.stdout.write(code + '\n');
    },
  );

  process.stdout.write('Pairing URI (scan QR or paste manually):\n');
  process.stdout.write(`  ${uri}\n\n`);
  process.stdout.write('Hook setup for Qoder CLI (HTTP hooks, loopback only):\n');
  process.stdout.write(`  export POCKET_QODER_TOKEN="${service.hookToken}"\n`);
  process.stdout.write(`  PowerShell: $env:POCKET_QODER_TOKEN="${service.hookToken}"\n`);
  process.stdout.write(`  Hook URLs: ${hookBase}/hooks/PermissionRequest, ${hookBase}/hooks/PreToolUse, ${hookBase}/hooks/PostToolUse, ...\n`);
  process.stdout.write(`  If allowedHttpHookUrls is configured, allow ${hookBase}/* and pass Authorization: Bearer \${POCKET_QODER_TOKEN}.\n`);

  const hostInfo = service.advertisedHostInfo;
  if (hostInfo.warning) {
    process.stdout.write(`\nNetwork notice: ${hostInfo.warning}\n`);
  }
  process.stdout.write('\nWaiting for a companion phone (Ctrl+C to stop)...\n');
}

export async function main(
  argv: string[] = process.argv.slice(2),
  deps: { runSdk?: RunSdkFunction } = {},
): Promise<number> {
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n`);
    process.stderr.write(HELP_TEXT);
    return 1;
  }

  if (args.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const service = new BridgeService({
    wsPort: args.wsPort,
    hookPort: args.hookPort,
    ...(args.host ? { host: args.host } : {}),
    approvalTimeoutMs: args.approvalTimeoutMs,
  });

  try {
    await service.start();
  } catch (err) {
    process.stderr.write(
      `Failed to start Pocket Qoder bridge: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    await service.close().catch(() => undefined);
    return 1;
  }

  printSetupInstructions(service);

  let shuttingDown = false;
  let resolveExit!: (code: number) => void;
  const exitPromise = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  const shutdown = (code: number): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void service.close().then(() => resolveExit(code), () => resolveExit(code));
  };

  const onSignal = () => shutdown(0);
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    if (args.run) {
      let runSdk = deps.runSdk;
      let shutdownRuntime: (() => Promise<unknown>) | undefined;
      if (!runSdk) {
        let mod: Record<string, unknown>;
        try {
          const runnerPath = './sdk-runner.js';
          mod = (await import(runnerPath)) as Record<string, unknown>;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'ERR_MODULE_NOT_FOUND') {
            process.stderr.write(
              'Agent SDK runner module (./sdk-runner.js) is not available in this installation yet. ' +
                'Use HTTP hooks mode or --mock.\n',
            );
            await service.close().catch(() => undefined);
            return 1;
          }
          throw err;
        }
        if (typeof mod.runSdk !== 'function') {
          process.stderr.write('Agent SDK runner module does not export runSdk().\n');
          await service.close().catch(() => undefined);
          return 1;
        }
        runSdk = mod.runSdk as RunSdkFunction;
        if (typeof mod.shutdownSdkRuntime === 'function') {
          shutdownRuntime = mod.shutdownSdkRuntime as () => Promise<unknown>;
        }
      }

      try {
        const status = await runSdk(service, args.prompt ?? '', {
          cwd: args.cwd ?? process.cwd(),
          ...(args.authMode !== undefined ? { authMode: args.authMode } : {}),
          ...(args.model !== undefined ? { model: args.model } : {}),
        });
        await service.close().catch(() => undefined);
        return status === 'SUCCESS' ? 0 : 1;
      } catch (err) {
        process.stderr.write(
          `Agent SDK run failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        await service.close().catch(() => undefined);
        return 1;
      } finally {
        if (shutdownRuntime) {
          await Promise.race([
            shutdownRuntime().catch(() => undefined),
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 5000);
              timer.unref();
            }),
          ]);
        }
      }
    }

    if (args.mock) {
      void runMock(service).catch((err: unknown) => {
        process.stderr.write(
          `Mock runner stopped: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        shutdown(1);
      });
    }

    return await exitPromise;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await service.close().catch(() => undefined);
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const thisPath = fileURLToPath(import.meta.url);
const isDirectRun =
  invokedPath !== '' &&
  (process.platform === 'win32'
    ? invokedPath.toLowerCase() === path.resolve(thisPath).toLowerCase()
    : invokedPath === path.resolve(thisPath));

if (isDirectRun) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
