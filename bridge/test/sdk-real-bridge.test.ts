import assert from 'node:assert/strict';
import test from 'node:test';
import type { SDKMessage } from '@qoder-ai/qoder-agent-sdk';
import { runSdk, type SdkQueryLike } from '../src/sdk-runner.js';
import { connectPhone, sleep, startBridge, waitUntil } from './helpers.js';

type Item = { kind: 'value'; value: SDKMessage } | { kind: 'end' };

class FakeStreamQuery implements SdkQueryLike {
  private items: Item[] = [];
  private waiter: ((item: Item) => void) | null = null;
  private ended = false;
  closeCalls = 0;
  interruptCalls = 0;
  onInterrupt?: () => void;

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
    this.onInterrupt?.();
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
    uuid: '00000000-0000-0000-0000-000000000001',
  } as unknown as SDKMessage;
}

function resultSuccess(sessionId: string, durationMs: number, text: string): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    session_id: sessionId,
    duration_ms: durationMs,
    duration_api_ms: durationMs,
    is_error: false,
    result: text,
  } as unknown as SDKMessage;
}

test('realBridge + fakeQuery: no provisional session, exactly one runtime session, snapshots clean, WS interrupt works', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, { approvalTimeoutMs: 30_000 });
  const phone1 = await connectPhone(wsPort, pairToken);
  const fakeQuery = new FakeStreamQuery();
  fakeQuery.onInterrupt = () => fakeQuery.end();

  const runPromise = runSdk(service, 'integration run', { cwd: 'D:/work/runtime-repo' }, {
    queryFn: () => fakeQuery,
  });

  await sleep(40);
  assert.equal(service.getSessionCount(), 0, 'no provisional session before system/init');
  assert.equal(phone1.countType('agent_state'), 0, 'no agent_state emitted for provisional session');

  fakeQuery.push(initMsg('runtime-only-id'));
  await waitUntil(() => service.getSession('runtime-only-id')?.capabilities.canInterrupt === true, 3000);
  assert.equal(service.getSessionCount(), 1, 'exactly one session after init');
  assert.ok(phone1.ofType('agent_state').every((m) => m.sessionId === 'runtime-only-id'));

  phone1.close();
  await phone1.closed();
  await waitUntil(() => !service.hasPhone(), 3000);

  const phone2 = await connectPhone(wsPort, pairToken);
  const midSnapshot = phone2.messages.find((m) => m.type === 'session_snapshot')!;
  const midSessions = midSnapshot.sessions as Array<Record<string, unknown>>;
  assert.equal(midSessions.length, 1, 'snapshot has only runtime session');
  assert.equal(midSessions[0].sessionId, 'runtime-only-id');

  // WS interrupt_session for runtime ID triggers SDK stop, aborts in-flight approval, ends session honestly.
  const pendingApproval = service.requestApproval({
    sessionId: 'runtime-only-id',
    toolName: 'Bash',
    toolInput: { command: 'sleep 30' },
    mode: 'AGENT_SDK',
  });
  await phone2.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'runtime-only-id');

  phone2.send({ type: 'interrupt_session', sessionId: 'runtime-only-id', timestamp: Date.now() });
  const approvalOutcome = await pendingApproval;
  assert.equal(approvalOutcome.decision, 'DENY');
  await waitUntil(() => fakeQuery.interruptCalls === 1, 3000);

  const status = await runPromise;
  assert.equal(status, 'ERROR');
  assert.equal(fakeQuery.closeCalls, 1);
  assert.equal(service.getSessionCount(), 1, 'still exactly one session after completion, no phantom record');
  assert.equal(service.getSession('runtime-only-id')!.capabilities.canInterrupt, false);

  await waitUntil(() => phone2.ofType('session_result').length >= 1, 3000);
  const agentStates = phone2.ofType('agent_state');
  assert.ok(agentStates.length > 0);
  for (const packet of agentStates) {
    assert.equal(packet.sessionId, 'runtime-only-id', 'every agent_state belongs to runtime session');
  }
  const results = phone2.ofType('session_result');
  assert.ok(results.every((r) => r.sessionId === 'runtime-only-id'));
  assert.equal(results[results.length - 1]!.status, 'ERROR');

  phone2.close();
  await phone2.closed();
  await waitUntil(() => !service.hasPhone(), 3000);

  const finalPhone = await connectPhone(wsPort, pairToken);
  const finalSnapshot = finalPhone.messages.find((m) => m.type === 'session_snapshot')!;
  const finalSessions = finalSnapshot.sessions as Array<Record<string, unknown>>;
  assert.deepEqual(
    finalSessions.map((s) => s.sessionId),
    ['runtime-only-id'],
  );
  assert.equal(finalSessions[0].state, 'ERROR');
  assert.deepEqual(finalSessions[0].capabilities, { canInterrupt: false, mode: 'AGENT_SDK' });

  finalPhone.close();
  await finalPhone.closed();
});

test('realBridge + fakeQuery: happy path init + result returns SUCCESS with one session and clean snapshot', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t);
  const fakeQuery = new FakeStreamQuery();
  fakeQuery.push(initMsg('rt-happy-1'));
  fakeQuery.push(resultSuccess('rt-happy-1', 640, 'Built and tested'));
  fakeQuery.end();

  const status = await runSdk(service, 'happy path', {}, { queryFn: () => fakeQuery });
  assert.equal(status, 'SUCCESS');
  assert.equal(service.getSessionCount(), 1);
  assert.equal(service.getSession('rt-happy-1')!.state, 'SUCCESS');
  assert.equal(fakeQuery.closeCalls, 1);

  const phone = await connectPhone(wsPort, pairToken);
  const snap = phone.messages[0]!;
  const sessions = snap.sessions as Array<Record<string, unknown>>;
  assert.deepEqual(sessions.map((s) => s.sessionId), ['rt-happy-1']);
  phone.close();
});

test('realBridge + fakeQuery: result fallback without init binds result.session_id exactly once (count 1)', async (t) => {
  const { service } = await startBridge(t);
  const fakeQuery = new FakeStreamQuery();
  fakeQuery.push(resultSuccess('rt-result-fallback', 120, 'Done without init'));
  fakeQuery.end();

  const status = await runSdk(service, 'fallback only', {}, { queryFn: () => fakeQuery });
  assert.equal(status, 'SUCCESS');
  assert.equal(service.getSessionCount(), 1);
  assert.ok(service.getSession('rt-result-fallback'));
});

test('realBridge + fakeQuery: failure before init or abort close creates zero phantom sessions', async (t) => {
  const { service } = await startBridge(t);

  const status = await runSdk(service, 'dies early', {}, {
    queryFn: () => {
      throw new Error('SDK subprocess failed to spawn');
    },
  });
  assert.equal(status, 'ERROR');
  assert.equal(service.getSessionCount(), 0, 'failed pre-init run must not leave a phantom session');

  // Host close during active real-bridge run: closedSignal listener wired to real lifecycleController.
  const fakeQuery = new FakeStreamQuery();
  fakeQuery.push(initMsg('rt-host-shutdown'));
  const closedSignal = service.closedSignal;
  const runPromise = runSdk(service, 'shutdown midstream', {}, {
    queryFn: (params) => {
      params.options?.abortController?.signal.addEventListener('abort', () => fakeQuery.end(), { once: true });
      return fakeQuery;
    },
  });

  await waitUntil(() => service.getSession('rt-host-shutdown') !== undefined, 3000);
  assert.equal(service.getSessionCount(), 1);
  assert.equal(closedSignal.aborted, false);

  const closePromise = service.close();
  assert.equal(closedSignal.aborted, true);
  assert.equal(await runPromise, 'ERROR');
  assert.equal(fakeQuery.closeCalls, 1);
  await closePromise;
  assert.equal(service.getSessionCount(), 0, 'bridge teardown clears sessions cleanly');
});
