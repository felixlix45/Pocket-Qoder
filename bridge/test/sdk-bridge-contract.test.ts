import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import type {
  CanUseTool,
  CanUseToolOptions,
  Options,
  PermissionResult,
  PermissionUpdate,
  SDKMessage,
} from '@qoder-ai/qoder-agent-sdk';
import { runSdk, type SdkQueryLike } from '../src/sdk-runner.js';
import { AndroidPhoneMirror, assertAllFramesValid } from './android-mirror.js';
import { sleep, startBridge, waitUntil } from './helpers.js';

type Item = { kind: 'value'; value: SDKMessage } | { kind: 'end' };

class FakeStreamQuery implements SdkQueryLike {
  private items: Item[] = [];
  private waiter: ((item: Item) => void) | null = null;
  private ended = false;
  closeCalls = 0;
  interruptCalls = 0;

  push(msg: SDKMessage): void {
    if (this.ended) return;
    const w = this.waiter;
    if (w) {
      this.waiter = null;
      w({ kind: 'value', value: msg });
    } else {
      this.items.push({ kind: 'value', value: msg });
    }
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    const w = this.waiter;
    if (w) {
      this.waiter = null;
      w({ kind: 'end' });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: (): Promise<IteratorResult<SDKMessage>> => {
        const head = this.items.shift();
        if (head && head.kind === 'value') return Promise.resolve({ value: head.value, done: false });
        if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise<Item>((resolve) => {
          this.waiter = resolve;
        }).then((item) =>
          item.kind === 'end'
            ? { value: undefined as never, done: true as const }
            : { value: item.value, done: false as const },
        );
      },
    };
  }

  async interrupt(): Promise<unknown> {
    this.interruptCalls++;
    return undefined;
  }

  async close(): Promise<void> {
    this.closeCalls++;
    this.end();
  }
}

function initMsg(sessionId: string): SDKMessage {
  return {
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    cwd: process.cwd(),
    permissionMode: 'default',
    uuid: '00000000-0000-0000-0000-0000000000c1',
  } as unknown as SDKMessage;
}

function resultMsg(sessionId: string, isError: boolean, text: string): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    session_id: sessionId,
    duration_ms: 420,
    duration_api_ms: 300,
    is_error: isError,
    result: text,
  } as unknown as SDKMessage;
}

function canUseOptions(toolUseID: string, signal: AbortSignal, extra: Partial<CanUseToolOptions> = {}): CanUseToolOptions {
  return { signal, toolUseID, ...extra };
}

function assertDenyShape(res: PermissionResult, toolUseID: string, interrupt: boolean): void {
  assert.equal(res.behavior, 'deny');
  if (res.behavior !== 'deny') return;
  assert.equal(typeof res.message, 'string');
  assert.ok(res.message.trim().length > 0, 'deny message must be non-empty');
  assert.equal(res.interrupt, interrupt);
  assert.equal(res.toolUseID, toolUseID);
}

test('runSdk + real BridgeService + Android mirror: permission lockdown, no phantom pre-init ID, concurrent canUseTool, session allow, close once', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, { approvalTimeoutMs: 20_000 });
  const mirror = await AndroidPhoneMirror.connect(wsPort, pairToken);
  t.after(() => mirror.ws.close());

  const fakeQuery = new FakeStreamQuery();
  let capturedOptions: Options | undefined;
  let capturedPrompt: string | undefined;
  const runP = runSdk(
    service,
    'contract parallel run',
    { cwd: 'D:/work/sdk-contract-repo', authMode: 'local' },
    {
      queryFn: ({ prompt, options }) => {
        capturedPrompt = prompt;
        capturedOptions = options;
        return fakeQuery;
      },
    },
  );

  await waitUntil(() => capturedOptions !== undefined, 3000);
  assert.equal(capturedPrompt, 'contract parallel run');
  const qOpts = capturedOptions!;
  assert.equal(qOpts.permissionMode, 'default');
  assert.equal(qOpts.allowDangerouslySkipPermissions, false);
  assert.deepEqual(qOpts.allowedTools, []);
  assert.deepEqual(qOpts.settingSources, []);
  assert.deepEqual(qOpts.plugins, []);
  assert.equal(qOpts.strictMcpConfig, true);
  assert.equal(qOpts.includeHookEvents, false);
  assert.equal(typeof qOpts.canUseTool, 'function');
  assert.ok(qOpts.abortController instanceof AbortController);
  assert.deepEqual(qOpts.auth, { type: 'qodercli' });
  const settings = qOpts.settings as {
    permissions?: { defaultMode?: string; disableBypassPermissionsMode?: string; allow?: unknown[] };
    security?: { disableYoloMode?: boolean };
  };
  assert.equal(settings.permissions?.defaultMode, 'default');
  assert.equal(settings.permissions?.disableBypassPermissionsMode, 'disable');
  assert.deepEqual(settings.permissions?.allow, []);
  assert.equal(settings.security?.disableYoloMode, true);

  // Before system/init no session record or agent_state may be emitted for runSdk's temporary UUID.
  await sleep(40);
  assert.equal(service.getSessionCount(), 0);
  assert.equal(mirror.countRawType('agent_state'), 0);
  assert.equal(mirror.state.sessions.length, 0);
  assert.ok(mirror.rawMessages.every((m) => m.sessionId === '*'), 'only wildcard snapshot before init');

  const sid = 'rt-sdk-contract-1';
  fakeQuery.push(initMsg(sid));
  await waitUntil(
    () => service.getSession(sid)?.capabilities.canInterrupt === true && mirror.sessionState(sid)?.state === 'THINKING',
    3000,
  );
  assert.equal(service.getSessionCount(), 1);
  assert.ok(
    mirror.rawMessages.filter((m) => m.type === 'agent_state').every((m) => m.sessionId === sid),
    'every agent_state uses bound runtime session ID',
  );

  const canUse: CanUseTool = qOpts.canUseTool!;
  const p1 = canUse('Bash', { command: 'echo one' }, canUseOptions('toolu_1', new AbortController().signal));
  const p2 = canUse('Bash', { command: 'echo two' }, canUseOptions('toolu_2', new AbortController().signal));
  await waitUntil(() => mirror.state.pendingApprovals.length === 2 && service.getPendingCount() === 2, 3000);

  const card1 = mirror.state.pendingApprovals[0]!;
  const card2 = mirror.state.pendingApprovals[1]!;
  assert.ok(card1.preview.includes('echo one'), `card1 preview expected echo one, got ${card1.preview}`);
  assert.ok(card2.preview.includes('echo two'));
  assert.notEqual(card1.requestId, card2.requestId);
  assert.equal(card1.sessionId, sid);
  assert.equal(card2.sessionId, sid);
  assert.equal(mirror.sessionState(sid)?.state, 'APPROVAL_NEEDED');
  assert.equal(service.getSession(sid)?.state, 'APPROVAL_NEEDED');

  assert.equal(mirror.tapApprove(), true);
  const r1 = await p1;
  assert.equal(r1.behavior, 'allow');
  if (r1.behavior === 'allow') {
    assert.deepEqual(r1.updatedInput, { command: 'echo one' });
    assert.equal(r1.toolUseID, 'toolu_1');
    assert.equal('updatedPermissions' in r1, false);
  }

  // Sibling card2 still pending: state must remain APPROVAL_NEEDED on bridge, last agent_state, and mirror.
  await waitUntil(
    () => mirror.state.pendingApprovals.length === 1 && mirror.dismissEvents().length === 1,
    3000,
  );
  await sleep(40);
  assert.equal(service.getSession(sid)?.state, 'APPROVAL_NEEDED');
  assert.equal(mirror.sessionState(sid)?.state, 'APPROVAL_NEEDED');
  const statesAfterFirst = mirror.rawMessages.filter((m) => m.type === 'agent_state');
  assert.equal(statesAfterFirst[statesAfterFirst.length - 1]!.state, 'APPROVAL_NEEDED');
  assert.equal(service.getPendingCount(), 1);
  assert.equal(mirror.dismissEvents()[0]!.requestId, card1.requestId);
  assert.equal(mirror.dismissEvents()[0]!.sessionId, sid);
  assert.ok(mirror.dismissEvents()[0]!.reason.length > 0);
  assert.equal(mirror.state.submittedRequestIds.size, 0);
  assert.equal(mirror.state.pendingApprovals[0]!.requestId, card2.requestId);
  assert.ok(mirror.isActionableHead(card2.requestId) !== null);
  assert.equal(mirror.overlayView().canAct, true);
  assert.equal(mirror.countRawType('session_snapshot'), 1);

  assert.equal(mirror.tapApprove(), true);
  const r2 = await p2;
  assert.equal(r2.behavior, 'allow');
  if (r2.behavior === 'allow') {
    assert.deepEqual(r2.updatedInput, { command: 'echo two' });
    assert.equal(r2.toolUseID, 'toolu_2');
  }

  await waitUntil(() => mirror.state.pendingApprovals.length === 0 && mirror.dismissEvents().length === 2, 3000);
  await waitUntil(() => mirror.sessionState(sid)?.state === 'THINKING', 3000);
  assert.equal(service.getSession(sid)?.state, 'THINKING');
  assert.deepEqual(mirror.dismissEvents().map((d) => d.requestId), [card1.requestId, card2.requestId]);
  assert.ok(mirror.dismissEvents().every((d) => d.sessionId === sid && d.reason.length > 0));

  // Sanitized session-allow through real canUseTool -> bridge -> Android card -> PermissionResult.
  const sessionSuggestions: PermissionUpdate[] = [
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'session',
      rules: [
        { toolName: 'Bash', ruleContent: 'npm test' },
        { toolName: 'Bash', ruleContent: 'npm *' },
      ],
    },
    { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
  ];
  const pSession = canUse(
    'Bash',
    { command: 'npm test' },
    canUseOptions('toolu_sess', new AbortController().signal, { suggestions: sessionSuggestions }),
  );
  await waitUntil(() => mirror.state.pendingApprovals.length === 1, 3000);
  assert.equal(mirror.overlayView().head?.supportsSessionAllow, true, 'card offers session allow after wildcard sanitization');
  assert.equal(mirror.tapApprove(true), true);
  const rSession = await pSession;
  assert.equal(rSession.behavior, 'allow');
  if (rSession.behavior === 'allow') {
    assert.equal(rSession.toolUseID, 'toolu_sess');
    assert.equal(rSession.updatedPermissions?.length, 1);
    const upd = rSession.updatedPermissions![0]!;
    assert.equal(upd.type, 'addRules');
    assert.equal(upd.destination, 'session');
    if (upd.type === 'addRules') {
      assert.deepEqual(upd.rules, [{ toolName: 'Bash', ruleContent: 'npm test' }]);
    }
  }
  await waitUntil(
    () => mirror.state.pendingApprovals.length === 0 && mirror.dismissEvents().length === 3 && mirror.sessionState(sid)?.state === 'THINKING',
    3000,
  );

  // AskUserQuestion via real canUseTool: cancel (DENY, no interrupt) then Deny & Stop (DENY interrupt=true).
  const questionPayload = {
    questions: [{ header: 'DB', question: 'Which DB?', options: [{ label: 'PG', description: 'postgres' }] }],
  };
  const pq1 = canUse('AskUserQuestion', questionPayload, canUseOptions('tu_q_cancel', new AbortController().signal));
  await waitUntil(() => mirror.state.pendingApprovals.length === 1 && mirror.state.pendingApprovals[0]!.questions.length === 1, 3000);
  assert.equal(mirror.sessionState(sid)?.state, 'QUESTION_NEEDED');
  assert.equal(service.getSession(sid)?.state, 'QUESTION_NEEDED');
  assert.equal(mirror.tapCancelQuestion(), true);
  const q1Res = await pq1;
  assertDenyShape(q1Res, 'tu_q_cancel', false);

  await waitUntil(() => mirror.state.pendingApprovals.length === 0 && mirror.dismissEvents().length === 4, 3000);
  await waitUntil(() => mirror.sessionState(sid)?.state === 'THINKING', 3000);

  const pq2 = canUse('AskUserQuestion', questionPayload, canUseOptions('tu_q_stop', new AbortController().signal));
  await waitUntil(() => mirror.state.pendingApprovals.length === 1 && mirror.state.pendingApprovals[0]!.questions.length === 1, 3000);
  assert.equal(mirror.overlayView().canDenyStop, true);
  assert.equal(mirror.tapDeny(true), true);
  const q2Res = await pq2;
  assertDenyShape(q2Res, 'tu_q_stop', true);
  assert.equal(fakeQuery.interruptCalls, 0, 'canUseTool interrupt result surfaces to SDK callback rather than q.interrupt()');

  await waitUntil(() => mirror.state.pendingApprovals.length === 0 && mirror.dismissEvents().length === 5, 3000);
  await waitUntil(() => mirror.sessionState(sid)?.state === 'THINKING', 3000);
  assert.equal(service.getPendingCount(), 0);
  assert.equal(service.getSession(sid)?.state, 'THINKING');

  fakeQuery.push(resultMsg(sid, false, 'all tasks done'));
  fakeQuery.end();
  const status = await runP;
  assert.equal(status, 'SUCCESS');
  assert.equal(fakeQuery.closeCalls, 1, 'runner closes SDK query exactly once in finally');

  await waitUntil(() => mirror.countRawType('session_result') === 1 && mirror.sessionState(sid)?.state === 'SUCCESS', 3000);
  assert.ok(
    mirror.events.some((e) => e.kind === 'SessionResult' && e.sessionId === sid && e.status === 'SUCCESS'),
    'Android codec+reducer processed session_result SUCCESS',
  );
  assert.equal(mirror.sessionState(sid)?.activeTool, null);
  assert.equal(service.getSessionCount(), 1);
  assert.equal(service.getSession(sid)?.state, 'SUCCESS');
  assert.ok(
    mirror.rawMessages
      .filter((m) => m.type === 'agent_state' || m.type === 'session_result')
      .every((m) => m.sessionId === sid),
    'no phantom pre-init UUID ever appears on session packets',
  );
  assert.equal(mirror.dismissEvents().length, 5);
  assertAllFramesValid(mirror);
});

test('runSdk + real BridgeService: is_error result and pre-init throw yield ERROR, session_result ERROR on wire, no phantom pre-init session, close once each', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, { approvalTimeoutMs: 10_000 });
  const mirror = await AndroidPhoneMirror.connect(wsPort, pairToken);
  t.after(() => mirror.ws.close());

  // Pre-init queryFn throw: no init session ever bound -> no session or session_result emitted, status ERROR.
  const preInitStatus = await runSdk(
    service,
    'dies before spawn',
    { authMode: 'local' },
    {
      queryFn: () => {
        throw new Error('synthetic pre-init spawn failure');
      },
    },
  );
  assert.equal(preInitStatus, 'ERROR');
  assert.equal(service.getSessionCount(), 0, 'no phantom session for pre-init failure');
  assert.equal(mirror.countRawType('session_result'), 0);
  assert.equal(mirror.countRawType('agent_state'), 0);

  // Bound session receives is_error:true result -> runSdk returns ERROR, closes query once, emits session_result ERROR.
  const sid = 'rt-sdk-error-result';
  const fakeQuery = new FakeStreamQuery();
  fakeQuery.push(initMsg(sid));
  const runP = runSdk(
    service,
    'will end with is_error',
    { authMode: 'local', cwd: 'D:/work/sdk-err' },
    { queryFn: () => fakeQuery },
  );
  await waitUntil(() => service.getSession(sid)?.capabilities.canInterrupt === true, 3000);
  fakeQuery.push(resultMsg(sid, true, 'boom happened'));
  fakeQuery.end();

  const status = await runP;
  assert.equal(status, 'ERROR');
  assert.equal(fakeQuery.closeCalls, 1);
  await waitUntil(() => mirror.countRawType('session_result') === 1 && mirror.sessionState(sid)?.state === 'ERROR', 3000);
  assert.ok(
    mirror.events.some((e) => e.kind === 'SessionResult' && e.sessionId === sid && e.status === 'ERROR'),
    'session_result status ERROR decoded and reduced by Android mirror',
  );
  assert.equal(service.getSessionCount(), 1, 'still only the single bound session');
  assert.ok(
    mirror.rawMessages
      .filter((m) => m.type === 'agent_state' || m.type === 'session_result')
      .every((m) => m.sessionId === sid),
  );
  assertAllFramesValid(mirror);
});

test('createCanUseTool real callback with outer task signal abort: fail-closed DENY shape + exact one bridge dismissal + mirror cleanup', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, { approvalTimeoutMs: 20_000 });
  const mirror = await AndroidPhoneMirror.connect(wsPort, pairToken);
  t.after(() => mirror.ws.close());

  const { createCanUseTool } = await import('../src/sdk-runner.js');
  const sid = 'outer-abort-contract-s';
  service.updateSession(sid, { state: 'TOOL_EXEC', capabilities: { mode: 'AGENT_SDK', canInterrupt: true } });
  await waitUntil(() => mirror.sessionState(sid)?.state === 'TOOL_EXEC', 3000);

  const canUse = createCanUseTool({ service, sessionId: sid });
  const taskAc = new AbortController();
  const pending = canUse('Bash', { command: 'sleep 30' }, canUseOptions('tu_outer_abort', taskAc.signal));
  await waitUntil(() => mirror.state.pendingApprovals.length === 1, 3000);
  const cardId = mirror.state.pendingApprovals[0]!.requestId;

  taskAc.abort();
  const res = await pending;
  assertDenyShape(res, 'tu_outer_abort', false);

  await waitUntil(() => mirror.dismissEvents().length === 1 && mirror.state.pendingApprovals.length === 0, 3000);
  await sleep(40);
  assert.equal(mirror.dismissEvents()[0]!.requestId, cardId);
  assert.equal(mirror.dismissEvents()[0]!.sessionId, sid);
  assert.equal(service.getPendingCount(), 0);
  assert.equal(mirror.state.submittedRequestIds.size, 0);
  assert.equal(service.getSession(sid)?.state, 'TOOL_EXEC');
  assert.equal(mirror.sessionState(sid)?.state, 'TOOL_EXEC');
  assertAllFramesValid(mirror);
});

interface ChildRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  elapsedMs: number;
  timedOut: boolean;
  stderr: string;
}

function runCliChild(args: string[], env: NodeJS.ProcessEnv): Promise<ChildRunResult> {
  return new Promise((resolve, reject) => {
    const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    if (!existsSync(cliPath)) {
      reject(new Error(`Built CLI not found at ${cliPath}; run npm run build before tests`));
      return;
    }
    const t0 = performance.now();
    const child = spawn(process.execPath, [cliPath, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stdout?.resume();
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 32_000) stderr += chunk.toString('utf8');
    });
    let timedOut = false;
    const killer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 8000);
    child.once('error', (err) => {
      clearTimeout(killer);
      reject(err);
    });
    child.once('close', (code, signal) => {
      clearTimeout(killer);
      resolve({ code, signal, elapsedMs: performance.now() - t0, timedOut, stderr });
    });
  });
}

test('built dist/cli.js exits code 1 (nonzero, bounded, no model call) for missing PAT and rounded-zero approval timeout', async () => {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  delete baseEnv.QODER_PERSONAL_ACCESS_TOKEN;

  const [missingPat, tinyTimeout] = await Promise.all([
    runCliChild(
      ['run', 'hi', '--ports', '0,0', '--host', '127.0.0.1', '--auth-mode', 'token'],
      { ...baseEnv },
    ),
    runCliChild(
      ['run', 'hi', '--ports', '0,0', '--approval-timeout', '0.0001'],
      { ...baseEnv },
    ),
  ]);

  assert.equal(missingPat.timedOut, false, `missing-PAT CLI timed out: ${missingPat.stderr}`);
  assert.equal(missingPat.signal, null);
  assert.equal(missingPat.code, 1, `missing-PAT CLI must exit 1, stderr=${missingPat.stderr}`);
  assert.ok(missingPat.elapsedMs < 8000);
  assert.doesNotMatch(missingPat.stderr, /Cannot find module|ERR_MODULE_NOT_FOUND/);

  assert.equal(tinyTimeout.timedOut, false, `tiny-timeout CLI timed out: ${tinyTimeout.stderr}`);
  assert.equal(tinyTimeout.signal, null);
  assert.equal(tinyTimeout.code, 1, `tiny-timeout CLI must exit 1, stderr=${tinyTimeout.stderr}`);
  assert.ok(tinyTimeout.elapsedMs < 8000);
  assert.doesNotMatch(tinyTimeout.stderr, /Cannot find module|ERR_MODULE_NOT_FOUND/);
});
