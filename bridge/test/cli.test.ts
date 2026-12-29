import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import type { Options, SDKMessage } from '@qoder-ai/qoder-agent-sdk';
import { main, parseCliArgs } from '../src/cli.js';
import { runMock } from '../src/mock.js';
import { runSdk, type SdkQueryLike } from '../src/sdk-runner.js';
import type { BridgeService } from '../src/service.js';
import { connectPhone, sleep, startBridge, waitUntil } from './helpers.js';

const require = createRequire(import.meta.url);
const bridgeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distCli = path.join(bridgeDir, 'dist', 'cli.js');

// Build once so dist/cli.js matches sources even when npm test is run without npm run build.
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.build.json'], {
  cwd: bridgeDir,
  stdio: 'pipe',
});

test('parseCliArgs handles flags, ports, timeout bounds, and run prompt', () => {
  const defaults = parseCliArgs([]);
  assert.equal(defaults.wsPort, 8787);
  assert.equal(defaults.hookPort, 8788);
  assert.equal(defaults.approvalTimeoutMs, 120_000);
  assert.equal(defaults.mock, false);
  assert.equal(defaults.run, false);

  const mockArgs = parseCliArgs(['--mock', '--host', '192.168.1.55', '--ports', '0,0', '--approval-timeout', '45']);
  assert.equal(mockArgs.mock, true);
  assert.equal(mockArgs.host, '192.168.1.55');
  assert.equal(mockArgs.wsPort, 0);
  assert.equal(mockArgs.hookPort, 0);
  assert.equal(mockArgs.approvalTimeoutMs, 45_000);

  const runArgs = parseCliArgs(['run', 'fix', 'the', 'login', 'bug']);
  assert.equal(runArgs.run, true);
  assert.equal(runArgs.prompt, 'fix the login bug');

  assert.throws(() => parseCliArgs(['run']), /prompt must not be empty/);
  assert.throws(() => parseCliArgs(['--approval-timeout', '600']), /< 600/);
  assert.throws(() => parseCliArgs(['--approval-timeout', '0']), /> 0/);
  assert.throws(() => parseCliArgs(['--ports', '123']), /two comma-separated ports/);
  assert.throws(() => parseCliArgs(['--ports', '99999,123']), /65535/);
  assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown argument/);

  assert.equal(parseCliArgs(['--help']).help, true);
});

test('parseCliArgs parses flags before/after run, quoted --flag prompts, -- delimiter, and validates authMode', () => {
  const quoted = parseCliArgs([
    'run',
    'explain --force and --auth-mode token flags',
    '--cwd',
    'D:/repo/work',
    '--auth-mode',
    'local',
    '--ports',
    '0,0',
  ]);
  assert.equal(quoted.run, true);
  assert.equal(quoted.prompt, 'explain --force and --auth-mode token flags');
  assert.equal(quoted.cwd, 'D:/repo/work');
  assert.equal(quoted.authMode, 'local');
  assert.equal(quoted.wsPort, 0);
  assert.equal(quoted.hookPort, 0);

  const beforeRun = parseCliArgs(['--ports', '1111,2222', '--cwd', '/tmp/r', 'run', 'do', 'work', '--auth-mode', 'token']);
  assert.equal(beforeRun.prompt, 'do work');
  assert.equal(beforeRun.wsPort, 1111);
  assert.equal(beforeRun.hookPort, 2222);
  assert.equal(beforeRun.cwd, '/tmp/r');
  assert.equal(beforeRun.authMode, 'token');

  const interleaved = parseCliArgs(['run', 'first', '--auth-mode=auto', '--ports=0,0', 'second', '--ws-port', '4321']);
  assert.equal(interleaved.prompt, 'first second');
  assert.equal(interleaved.authMode, 'auto');
  assert.equal(interleaved.hookPort, 0);
  assert.equal(interleaved.wsPort, 4321);

  const delim1 = parseCliArgs(['run', '--', '--force', '--auth-mode', 'local']);
  assert.equal(delim1.prompt, '--force --auth-mode local');
  assert.equal(delim1.authMode, undefined);

  const delim2 = parseCliArgs(['run', 'git', 'status', '--', '--short', '-s']);
  assert.equal(delim2.prompt, 'git status --short -s');

  // Prompt words containing run after subcommand are prompt content, not a second subcommand.
  assert.equal(parseCliArgs(['run', 'run', 'tests']).prompt, 'run tests');

  for (const badMode of ['bogus', 'AUTO', 'bypassPermissions']) {
    assert.throws(() => parseCliArgs(['run', 'x', '--auth-mode', badMode]), /--auth-mode must be auto, token, or local/);
  }
  assert.throws(() => parseCliArgs(['--auth-mode', 'bad', 'run', 'x']), /--auth-mode must be auto, token, or local/);
  assert.throws(() => parseCliArgs(['run', 'x', '--auth-mode']), /requires a value/);
  assert.throws(() => parseCliArgs(['run', 'x', '--auth-mode=']), /requires a value/);
  assert.throws(() => parseCliArgs(['run', 'x', '--cwd', '--auth-mode', 'local']), /Flag --cwd requires a value/);

  assert.throws(() => parseCliArgs(['run', 'hi', '--unknown-flag']), /Unknown argument/);

  assert.equal(parseCliArgs(['--model', 'Kimi-K3.2-Flash', 'run', 'task']).model, 'Kimi-K3.2-Flash');
  assert.equal(parseCliArgs(['run', 'task', '--model=Kimi-K3.2-Flash']).model, 'Kimi-K3.2-Flash');
  assert.equal(parseCliArgs(['run', '--', '--model', 'literal']).prompt, '--model literal');
  assert.throws(() => parseCliArgs(['run', 'x', '--model']), /requires a value/);
  assert.throws(() => parseCliArgs(['run', 'x', '--model=']), /requires a value/);
  assert.throws(() => parseCliArgs(['run', 'x', '--model', '  ']), /non-empty model name/);
  assert.throws(() => parseCliArgs(['--unknown-flag', 'run', 'hi']), /Unknown argument/);
  assert.throws(() => parseCliArgs(['stray', 'run', 'hi']), /Unknown argument/);
  assert.throws(() => parseCliArgs(['--', 'run', 'hi']), /Unknown argument/);

  assert.throws(() => parseCliArgs(['run']), /prompt must not be empty/);
  assert.throws(() => parseCliArgs(['run', '--cwd', '/tmp']), /prompt must not be empty/);
  assert.throws(() => parseCliArgs(['run', '--']), /prompt must not be empty/);
  assert.throws(() => parseCliArgs(['run', '   ']), /prompt must not be empty/);
  assert.throws(() => parseCliArgs(['run', 'task', '--mock']), /not both/);
});

async function runQuiet<T>(fn: () => Promise<T>): Promise<T> {
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  const origLog = console.log;
  const origError = console.error;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  console.log = () => undefined;
  console.error = () => undefined;
  try {
    return await fn();
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    console.log = origLog;
    console.error = origError;
  }
}

function cliInitMsg(sessionId: string): SDKMessage {
  return {
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    cwd: process.cwd(),
    permissionMode: 'default',
    uuid: '00000000-0000-0000-0000-000000000002',
  } as unknown as SDKMessage;
}

function cliResultMsg(sessionId: string, isError: boolean): SDKMessage {
  return (isError
    ? {
        type: 'result',
        subtype: 'error_during_execution',
        session_id: sessionId,
        duration_ms: 25,
        duration_api_ms: 25,
        is_error: true,
        errors: ['fake CLI execution blew up'],
      }
    : {
        type: 'result',
        subtype: 'success',
        session_id: sessionId,
        duration_ms: 25,
        duration_api_ms: 25,
        is_error: false,
        result: 'completed fine',
      }) as unknown as SDKMessage;
}

class PreloadedQuery implements SdkQueryLike {
  closeCalls = 0;
  constructor(
    private readonly messages: SDKMessage[],
    private error?: unknown,
  ) {}

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    const self = this;
    let index = 0;
    return {
      async next(): Promise<IteratorResult<SDKMessage>> {
        if (index < self.messages.length) {
          return { value: self.messages[index++]!, done: false };
        }
        if (self.error !== undefined) {
          const err = self.error;
          self.error = undefined;
          throw err;
        }
        return { value: undefined, done: true };
      },
    };
  }

  async interrupt(): Promise<unknown> {
    return undefined;
  }

  async close(): Promise<void> {
    this.closeCalls++;
  }
}

test('main run maps runSdk SUCCESS/ERROR to exit 0/1 (including fake query error results) without process.exitCode mutation', async (t) => {
  const exitBefore = process.exitCode;
  const sigintBefore = getEventListeners(process, 'SIGINT').length;
  const sigtermBefore = getEventListeners(process, 'SIGTERM').length;
  const markerDir = mkdtempSync(path.join(os.tmpdir(), 'pq-cli-test-'));
  const markerFile = path.join(markerDir, 'should-not-exist');
  t.after(() => {
    rmSync(markerDir, { recursive: true, force: true });
  });

  await runQuiet(async () => {
    // Success result -> exit 0.
    const okQuery = new PreloadedQuery([cliInitMsg('cli-ok-s'), cliResultMsg('cli-ok-s', false)]);
    const okCode = await main(
      ['run', 'summarize', '--cwd', process.cwd(), '--auth-mode', 'local', '--ports', '0,0', '--host', '127.0.0.1'],
      {
        runSdk: (service, prompt, options) =>
          runSdk(service, prompt, options, { queryFn: () => okQuery }),
      },
    );
    assert.equal(okCode, 0);
    assert.equal(okQuery.closeCalls, 1);

    // SDK error result -> runSdk returns ERROR and main returns 1 (never exit 0).
    const errQuery = new PreloadedQuery([cliInitMsg('cli-err-s'), cliResultMsg('cli-err-s', true)]);
    const errCode = await main(['run', 'fail please', '--ports', '0,0', '--host', '127.0.0.1'], {
      runSdk: (service, prompt, options) =>
        runSdk(service, prompt, options, { queryFn: () => errQuery }),
    });
    assert.equal(errCode, 1);
    assert.equal(errQuery.closeCalls, 1);

    // Stream throw -> exit 1.
    const throwQuery = new PreloadedQuery([cliInitMsg('cli-throw-s')], new Error('fake transport died'));
    const throwCode = await main(['run', 'explode', '--ports=0,0', '--host=127.0.0.1'], {
      runSdk: (service, prompt, options) =>
        runSdk(service, prompt, options, { queryFn: () => throwQuery }),
    });
    assert.equal(throwCode, 1);
    assert.equal(throwQuery.closeCalls, 1);

    // runSdk rejection -> caught by main, returns 1, closes bridge.
    let closedAfterThrow = false;
    const rejectCode = await main(['run', 'reject task', '--ports', '0,0', '--host', '127.0.0.1'], {
      runSdk: async (service) => {
        const originalClose = service.close.bind(service);
        service.close = () => {
          closedAfterThrow = true;
          return originalClose();
        };
        throw new Error('unexpected runSdk throw');
      },
    });
    assert.equal(rejectCode, 1);
    assert.equal(closedAfterThrow, true);

    // Literal prompt via -- is forwarded verbatim to runSdk and never executed in a shell.
    let seenPrompt = '';
    let seenAuthMode: string | undefined;
    const literalPrompt = `echo $(touch ${markerFile}) --force`;
    const literalCode = await main(
      ['--auth-mode', 'token', '--ports', '0,0', '--host', '127.0.0.1', 'run', '--', literalPrompt],
      {
        runSdk: async (_service, prompt, options) => {
          seenPrompt = prompt;
          seenAuthMode = options.authMode;
          return 'SUCCESS';
        },
      },
    );
    assert.equal(literalCode, 0);
    assert.equal(seenPrompt, literalPrompt);
    assert.equal(seenAuthMode, 'token');
    assert.equal(existsSync(markerFile), false, 'prompt must never be executed through a shell');
  });

  assert.equal(process.exitCode, exitBefore, 'main must not mutate process.exitCode');
  assert.equal(process.exitCode, undefined);
  assert.equal(getEventListeners(process, 'SIGINT').length, sigintBefore);
  assert.equal(getEventListeners(process, 'SIGTERM').length, sigtermBefore);
});

class HangingStreamQuery implements SdkQueryLike {
  private items: SDKMessage[] = [];
  private waiter: (() => void) | null = null;
  private ended = false;
  closeCalls = 0;

  push(msg: SDKMessage): void {
    this.items.push(msg);
    this.waiter?.();
  }

  end(): void {
    this.ended = true;
    this.waiter?.();
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    const self = this;
    return {
      async next(): Promise<IteratorResult<SDKMessage>> {
        while (self.items.length === 0) {
          if (self.ended) return { value: undefined, done: true };
          await new Promise<void>((resolve) => {
            self.waiter = resolve;
          });
          self.waiter = null;
        }
        return { value: self.items.shift()!, done: false };
      },
    };
  }

  async interrupt(): Promise<unknown> {
    return undefined;
  }

  async close(): Promise<void> {
    this.closeCalls++;
    this.end();
  }
}

test('CLI host shutdown (SIGINT/SIGTERM and direct service.close) aborts active canUseTool, ends stream, and exits nonzero', async (t) => {
  const scenarios: Array<{ label: string; trigger: (svc: BridgeService) => void }> = [
    { label: 'SIGINT', trigger: () => { process.emit('SIGINT'); } },
    { label: 'SIGTERM', trigger: () => { process.emit('SIGTERM'); } },
    { label: 'service.close', trigger: (svc) => { void svc.close(); } },
  ];

  for (const scenario of scenarios) {
    const exitBefore = process.exitCode;
    const sigintBefore = getEventListeners(process, 'SIGINT').length;
    const sigtermBefore = getEventListeners(process, 'SIGTERM').length;

    await runQuiet(async () => {
      let capturedService: BridgeService | undefined;
      let capturedQuery: HangingStreamQuery | undefined;
      let capturedOptions: Options | undefined;
      let queryAbortSignal: AbortSignal | undefined;
      let listenersBefore = -1;
      let listenersAfter = -2;

      const runCodePromise = main(
        ['run', `host shutdown ${scenario.label}`, '--ports', '0,0', '--host', '127.0.0.1', '--auth-mode', 'local'],
        {
          runSdk: async (service, prompt, options) => {
            capturedService = service;
            listenersBefore = getEventListeners(service.closedSignal, 'abort').length;
            const fake = new HangingStreamQuery();
            capturedQuery = fake;
            fake.push(cliInitMsg('cli-shutdown-sess'));
            const status = await runSdk(service, prompt, options, {
              queryFn: (params) => {
                capturedOptions = params.options;
                const sig = params.options?.abortController?.signal;
                assert.ok(sig, 'runSdk passes abortController to query options');
                queryAbortSignal = sig;
                sig.addEventListener('abort', () => fake.end(), { once: true });
                return fake;
              },
            });
            listenersAfter = getEventListeners(service.closedSignal, 'abort').length;
            return status;
          },
        },
      );

      await waitUntil(() => capturedService?.getSession('cli-shutdown-sess') !== undefined, 3000);
      const svc = capturedService!;
      const phone = await connectPhone(svc.wsPort, svc.pairToken);

      const canUseTool = capturedOptions?.canUseTool;
      assert.ok(canUseTool, 'query canUseTool callback supplied');
      const pendingTool = canUseTool('Bash', { command: 'sleep 60' }, {
        signal: new AbortController().signal,
        toolUseID: `tu-shutdown-${scenario.label}`,
      });
      await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'cli-shutdown-sess', 3000);
      assert.equal(svc.getPendingCount(), 1);

      scenario.trigger(svc);
      assert.equal(svc.closedSignal.aborted, true, 'closedSignal aborts synchronously on shutdown');

      const toolResult = await pendingTool;
      assert.equal(toolResult.behavior, 'deny', 'active canUseTool denied on host shutdown');
      if (toolResult.behavior === 'deny') assert.equal(toolResult.interrupt, false);

      const code = await runCodePromise;
      assert.notEqual(code, 0, `host shutdown (${scenario.label}) must not exit 0`);
      assert.equal(code, 1);
      assert.equal(queryAbortSignal?.aborted, true, 'query abortController aborted on host shutdown');
      assert.equal(capturedQuery!.closeCalls, 1, 'query.close called exactly once');
      assert.equal(listenersAfter, listenersBefore, 'closedSignal abort listener removed in finally');

      // No midstream tools after host shutdown: further canUseTool calls deny without enqueueing.
      const lateTool = await canUseTool('Bash', { command: 'echo late' }, {
        signal: new AbortController().signal,
        toolUseID: 'tu-after-shutdown',
      });
      assert.equal(lateTool.behavior, 'deny');
      assert.equal(svc.getPendingCount(), 0);

      await svc.close();
      phone.close();
    });

    assert.equal(process.exitCode, exitBefore, 'process.exitCode untouched by CLI run tests');
    assert.equal(process.exitCode, undefined);
    assert.equal(getEventListeners(process, 'SIGINT').length, sigintBefore, 'no SIGINT listener leak');
    assert.equal(getEventListeners(process, 'SIGTERM').length, sigtermBefore, 'no SIGTERM listener leak');
  }
});

test('built dist/cli.js starts with #!/usr/bin/env node and --help works', async () => {
  assert.ok(existsSync(distCli), 'dist/cli.js should exist after build');
  const firstLine = readFileSync(distCli, 'utf8').split(/\r?\n/, 1)[0];
  assert.equal(firstLine, '#!/usr/bin/env node');

  const helpOut = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [distCli, '--help'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(helpOut.code, 0);
  for (const expected of ['--mock', '--host', '--ports', '--approval-timeout', 'run <prompt>']) {
    assert.ok(helpOut.stdout.includes(expected), `help output missing ${expected}`);
  }

  const badOut = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [distCli, '--approval-timeout', '999'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('close', (code) => resolve({ code, stderr }));
  });
  assert.equal(badOut.code, 1);
  assert.match(badOut.stderr, /--approval-timeout/);
});

test('runMock cycles states, waits for real phone decisions, honors approve and deny, canInterrupt=false', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, { approvalTimeoutMs: 5000 });
  const phone = await connectPhone(wsPort, pairToken);
  const controller = new AbortController();

  const mockPromise = runMock(service, {
    sessionId: 'mock-unit-s',
    repoName: 'mock-repo',
    stepDelayMs: 30,
    signal: controller.signal,
  });
  t.after(async () => {
    controller.abort();
    await mockPromise.catch(() => undefined);
  });

  // Observe TOOL_EXEC with activeSubagents=2 and MOCK canInterrupt=false.
  const toolExecState = (await phone.waitFor(
    (m) => m.type === 'agent_state' && m.sessionId === 'mock-unit-s' && m.state === 'TOOL_EXEC',
    5000,
  )) as Record<string, unknown>;
  assert.equal(toolExecState.activeSubagents, 2);
  assert.deepEqual(toolExecState.capabilities, { canInterrupt: false, mode: 'MOCK' });

  // First approval_required: verify mock WAITS for real phone tap (no auto-decide).
  const req1 = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'mock-unit-s')) as Record<string, unknown>;
  assert.equal(phone.ofType('session_result').length, 0);
  await sleep(180);
  assert.equal(service.updateSession('mock-unit-s', {}).state, 'APPROVAL_NEEDED', 'mock auto-decided without phone tap');
  assert.equal(service.getPendingCount(), 1);
  assert.equal(req1.supportsSessionAllow, true);

  // Phone approves -> SUCCESS session_result.
  phone.send({
    type: 'approval_decision',
    sessionId: 'mock-unit-s',
    requestId: req1.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
  });
  const res1 = await phone.waitFor((m) => m.type === 'session_result' && m.sessionId === 'mock-unit-s');
  assert.equal(res1.status, 'SUCCESS');
  assert.equal(typeof res1.durationMs, 'number');

  // Second cycle approval -> DENY -> ERROR session_result.
  const req2 = (await phone.waitFor(
    (m) => m.type === 'approval_required' && m.sessionId === 'mock-unit-s' && m.requestId !== req1.requestId,
    5000,
  )) as Record<string, unknown>;
  phone.send({
    type: 'approval_decision',
    sessionId: 'mock-unit-s',
    requestId: req2.requestId,
    timestamp: Date.now(),
    decision: 'DENY',
    reason: 'Denied in mock test',
  });
  await phone.waitFor((m) => m.type === 'session_result' && m.sessionId === 'mock-unit-s' && m.status === 'ERROR');

  controller.abort();
  await mockPromise;
  assert.equal(service.getPendingCount(), 0);
  phone.close();
});

test('CLI daemon child process prints QR pairing URI + hook setup, serves real clients, exits on signal', async (t) => {
  const child: ChildProcess = spawn(process.execPath, [distCli, '--ports', '0,0', '--host', '127.0.0.1'], {
    cwd: bridgeDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, POCKET_QODER_TOKEN: '', POCKET_QODER_PAIR_TOKEN: '' },
  });

  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (d: Buffer) => {
    stdout += d.toString('utf8');
  });
  child.stderr!.on('data', (d: Buffer) => {
    stderr += d.toString('utf8');
  });

  t.after(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  });

  // Wait for pairing URI and setup block.
  const deadline = Date.now() + 8000;
  let pairingUri = '';
  while (Date.now() < deadline) {
    const m = stdout.match(/pocketqoder:\/\/pair\?url=[^\s]+&token=[0-9a-f]+/);
    if (m && stdout.includes('POCKET_QODER_TOKEN=')) {
      pairingUri = m[0];
      break;
    }
    if (child.exitCode !== null) {
      throw new Error(`CLI exited early (code=${child.exitCode}): stderr=${stderr}\nstdout=${stdout}`);
    }
    await sleep(50);
  }
  assert.ok(pairingUri, `pairing URI not printed. stdout=${stdout} stderr=${stderr}`);

  const parsedUri = new URL(pairingUri);
  assert.equal(parsedUri.protocol, 'pocketqoder:');
  assert.equal(parsedUri.hostname, 'pair');
  const wsUrl = parsedUri.searchParams.get('url')!;
  const pairToken = parsedUri.searchParams.get('token')!;
  assert.match(wsUrl, /^ws:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(pairToken.length >= 16);

  const tokenMatch = stdout.match(/export POCKET_QODER_TOKEN="([^"]+)"/);
  assert.ok(tokenMatch, `hook setup block missing POCKET_QODER_TOKEN export. stdout=${stdout}`);
  const hookToken = tokenMatch![1]!;
  assert.notEqual(hookToken, pairToken, 'hook and pair tokens must be distinct');

  // Connect real WS phone using advertised URL from QR + pair token.
  const phone = new WebSocket(`${wsUrl}?token=${encodeURIComponent(pairToken)}`);
  phone.on('error', () => undefined);
  const snapshot = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for child snapshot')), 4000);
    phone.on('message', (data) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (parsed.type === 'session_snapshot') {
          clearTimeout(timer);
          resolve(parsed);
        }
      } catch {
        // ignore
      }
    });
  });
  assert.equal(snapshot.sessionId, '*');
  assert.ok(Array.isArray(snapshot.sessions));
  phone.close();
  await new Promise<void>((resolve) => phone.on('close', () => resolve()));

  // Extract hook port from hook URL line and POST SessionStart.
  const hookUrlMatch = stdout.match(/Hook endpoint \(loopback only\): (http:\/\/127\.0\.0\.1:\d+)\/hooks/);
  assert.ok(hookUrlMatch, `hook URL not printed: ${stdout}`);
  const hookBase = hookUrlMatch![1]!;
  const hookRes = await fetch(`${hookBase}/hooks/SessionStart`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${hookToken}`,
      'content-type': 'application/json',
      connection: 'close',
    },
    body: JSON.stringify({ session_id: 'cli-child-s', hook_event_name: 'SessionStart', source: 'startup' }),
  });
  assert.equal(hookRes.status, 200);
  assert.deepEqual(await hookRes.json(), {});

  // SIGINT graceful shutdown on POSIX; terminate promptly on Windows.
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  child.kill('SIGINT');
  const timeout = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }, 6000);
  const exitResult = await exitPromise;
  clearTimeout(timeout);
  if (process.platform !== 'win32') {
    assert.equal(exitResult.code, 0);
  } else {
    assert.ok(exitResult.code !== null || exitResult.signal !== null);
  }
});

test('CLI --mock mode child process reaches APPROVAL_NEEDED and approves via WS client', async (t) => {
  const child = spawn(process.execPath, [distCli, '--mock', '--ports', '0,0', '--host', '127.0.0.1', '--approval-timeout', '30'], {
    cwd: bridgeDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (d: Buffer) => {
    stdout += d.toString('utf8');
  });
  child.stderr!.on('data', (d: Buffer) => {
    stderr += d.toString('utf8');
  });
  t.after(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  });

  const deadline = Date.now() + 8000;
  let pairingUri = '';
  while (Date.now() < deadline) {
    const m = stdout.match(/pocketqoder:\/\/pair\?url=[^\s]+&token=[0-9a-f]+/);
    if (m) {
      pairingUri = m[0];
      break;
    }
    await sleep(40);
  }
  assert.ok(pairingUri, `mock CLI pairing URI not printed: ${stdout} ${stderr}`);
  const parsedUri = new URL(pairingUri);
  const wsUrl = parsedUri.searchParams.get('url')!;
  const pairToken = parsedUri.searchParams.get('token')!;

  const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(pairToken)}`);
  ws.on('error', () => undefined);

  const approval = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mock child never emitted approval_required')), 15000);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type === 'approval_required') {
        clearTimeout(timer);
        resolve(msg);
      }
    });
  });

  assert.equal(approval.actionType, 'BASH_COMMAND');
  assert.equal(typeof approval.riskLevel, 'string');

  const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mock child never emitted session_result after approve')), 6000);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type === 'session_result' && msg.sessionId === approval.sessionId) {
        clearTimeout(timer);
        resolve(msg);
      }
    });
    ws.send(
      JSON.stringify({
        type: 'approval_decision',
        sessionId: approval.sessionId,
        requestId: approval.requestId,
        timestamp: Date.now(),
        decision: 'APPROVE',
      }),
    );
  });
  assert.equal(result.status, 'SUCCESS');
  assert.equal(typeof result.filesChanged, 'number');
  assert.equal(typeof result.durationMs, 'number');

  const closed = new Promise<void>((resolve) => ws.on('close', () => resolve()));
  ws.terminate();
  await closed;
  child.kill('SIGKILL');
  await new Promise<void>((resolve) => child.on('close', () => resolve()));
});

test('main run forwards --model to runSdk options', async (t) => {
  let seenModel: string | undefined;
  await runQuiet(async () => {
    const code = await main(
      ['--model', 'Kimi-K3.2-Flash', '--ports', '0,0', '--host', '127.0.0.1', 'run', 'summarize'],
      {
        runSdk: async (_service, _prompt, options) => {
          seenModel = options.model;
          return 'SUCCESS';
        },
      },
    );
    assert.equal(code, 0);
  });
  assert.equal(seenModel, 'Kimi-K3.2-Flash');
});
